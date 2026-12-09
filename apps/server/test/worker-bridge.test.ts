import http from "node:http";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseVoiceBridgeUrl } from "../src/lib/config";
import { createLocalOnlyGuard, ownerMiddleware } from "../src/middlewares/owner";
import { createWorkerRouter, extractWorkerPrompt, formatSpokenSummary, verifyWorkerBearerToken } from "../src/routes/worker";

describe("worker bridge config and helpers", () => {
  it("parses AMUSE_VOICE_BRIDGE_URL and rejects non-http or malformed values", () => {
    expect(parseVoiceBridgeUrl(undefined)).toBeUndefined();
    expect(parseVoiceBridgeUrl("   ")).toBeUndefined();
    expect(parseVoiceBridgeUrl("http://127.0.0.1:8917/")).toBe("http://127.0.0.1:8917");
    expect(parseVoiceBridgeUrl("https://bridge.example.ts.net:8443///")).toBe("https://bridge.example.ts.net:8443");
    expect(parseVoiceBridgeUrl("ws://127.0.0.1:8917")).toBeUndefined();
    expect(parseVoiceBridgeUrl("not a url")).toBeUndefined();
  });

  it("verifies bearer AMUSE_WORKER_TOKEN in constant time", () => {
    expect(verifyWorkerBearerToken("Bearer secret-123", "secret-123")).toBe(true);
    expect(verifyWorkerBearerToken("bearer secret-123", "secret-123")).toBe(true);
    expect(verifyWorkerBearerToken("Bearer wrong", "secret-123")).toBe(false);
    expect(verifyWorkerBearerToken("Basic secret-123", "secret-123")).toBe(false);
    expect(verifyWorkerBearerToken(undefined, "secret-123")).toBe(false);
    expect(verifyWorkerBearerToken("Bearer secret-123", undefined)).toBe(false);
  });

  it("extracts prompt from explicit prompt or last user message", () => {
    expect(extractWorkerPrompt({ prompt: "  Check calendar  " })).toBe("Check calendar");
    expect(
      extractWorkerPrompt({
        messages: [
          { role: "system", content: "ignore" },
          { role: "user", content: "First ask" },
          { role: "assistant", content: "First reply" },
          { role: "user", content: "Summarize today's inbox" },
        ],
      }),
    ).toBe("Summarize today's inbox");
    expect(
      extractWorkerPrompt({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Part 1" },
              { type: "text", text: "Part 2" },
            ],
          },
        ],
      }),
    ).toBe("Part 1 Part 2");
    expect(extractWorkerPrompt({ messages: [{ role: "assistant", content: "Only assistant" }] })).toBe("");
  });

  it("formats concise spoken summaries free of markdown and excessive length", () => {
    expect(formatSpokenSummary("**Done!** Check [the doc](https://example.com) and `status`.")).toBe("Done! Check the doc and status.");
    expect(formatSpokenSummary("```ts\nconst x = 1;\n```\nFinished running tests.")).toBe("Finished running tests.");
    const longText = "First sentence is clear. " + "Word ".repeat(140) + "Final.";
    const summary = formatSpokenSummary(longText, 120);
    expect(summary.length).toBeLessThanOrEqual(121);
  });
});

describe("POST /api/worker/v1/chat/completions", () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      s.closeAllConnections?.();
      await new Promise<void>((r) => s.close(() => r()));
    }
  });

  async function startTestApp(opts: {
    token?: string;
    startRunResult?: { id: number } | null;
    runStatus?: "done" | "error" | "failed" | "stopped" | "hang";
    runError?: string;
    summaryText?: string;
  }) {
    const listeners = new Set<(ev: any) => void>();
    const startRunFn = vi.fn(async (runOpts: any) => {
      if (opts.startRunResult === null) return null;
      const run = opts.startRunResult ?? { id: 42 };
      if (opts.runStatus !== "hang") {
        setTimeout(() => {
          for (const fn of listeners) {
            fn({ type: "run", run: { id: run.id, status: opts.runStatus ?? "done", error: opts.runError ?? null } });
          }
        }, 10);
      }
      return run as any;
    });

    const app = express();
    app.use(createLocalOnlyGuard());
    app.use(express.json());
    app.use(ownerMiddleware);
    app.use(
      "/api",
      createWorkerRouter({
        getToken: () => opts.token,
        authMiddleware: (_req, _res, next) => next(),
        startRunFn,
        getMainChatIdFn: async () => 7,
        subscribeFn: (_userId, fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        fetchSummaryFn: async () => opts.summaryText ?? "Checked your inbox. You have **2** unread messages.",
      }),
    );

    const server = http.createServer(app);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    return { baseUrl: `http://127.0.0.1:${addr.port}`, startRunFn };
  }

  it("enforces localOnlyGuard host, origin, and JSON content-type checks", async () => {
    const { baseUrl } = await startTestApp({ token: "test-token" });
    const url = new URL(`${baseUrl}/api/worker/v1/chat/completions`);

    const nonLocalHostStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: "POST",
          headers: {
            Host: "evil.example.com",
            "Content-Type": "application/json",
            Authorization: "Bearer test-token",
          },
        },
        (res) => resolve(res.statusCode ?? 0),
      );
      req.on("error", reject);
      req.write(JSON.stringify({ prompt: "hi" }));
      req.end();
    });
    expect(nonLocalHostStatus).toBe(403);

    const crossOrigin = await fetch(`${baseUrl}/api/worker/v1/chat/completions`, {
      method: "POST",
      headers: { Origin: "https://evil.example.com", "Content-Type": "application/json", Authorization: "Bearer test-token" },
      body: JSON.stringify({ prompt: "hi" }),
    });
    expect(crossOrigin.status).toBe(403);

    const wrongType = await fetch(`${baseUrl}/api/worker/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "text/plain", Authorization: "Bearer test-token" },
      body: "hi",
    });
    expect(wrongType.status).toBe(415);
  });

  it("returns 503 when AMUSE_WORKER_TOKEN is unset and 401 on missing/invalid bearer token", async () => {
    const disabled = await startTestApp({ token: undefined });
    const r503 = await fetch(`${disabled.baseUrl}/api/worker/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer anything" },
      body: JSON.stringify({ prompt: "hi" }),
    });
    expect(r503.status).toBe(503);

    const enabled = await startTestApp({ token: "top-secret" });
    const rMissing = await fetch(`${enabled.baseUrl}/api/worker/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "hi" }),
    });
    expect(rMissing.status).toBe(401);

    const rWrong = await fetch(`${enabled.baseUrl}/api/worker/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer wrong-secret" },
      body: JSON.stringify({ prompt: "hi" }),
    });
    expect(rWrong.status).toBe(401);
  });

  it("dispatches executeRun via startRun and returns concise spoken summary", async () => {
    const { baseUrl, startRunFn } = await startTestApp({
      token: "worker-secret",
      summaryText: "Here is the **summary**: [Report](https://example.com) is ready.",
    });

    const bad = await fetch(`${baseUrl}/api/worker/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer worker-secret" },
      body: JSON.stringify({ messages: [] }),
    });
    expect(bad.status).toBe(400);

    const ok = await fetch(`${baseUrl}/api/worker/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer worker-secret" },
      body: JSON.stringify({
        model: "amuse-worker",
        messages: [{ role: "user", content: "Summarize my latest report" }],
      }),
    });
    expect(ok.status).toBe(200);
    const json = (await ok.json()) as any;
    expect(json.id).toBe("amuse-run-42");
    expect(json.object).toBe("chat.completion");
    expect(json.choices[0].message.role).toBe("assistant");
    expect(json.choices[0].message.content).toBe("Here is the summary: Report is ready.");
    expect(json.amuse).toEqual({ runId: 42, chatId: 7, status: "done" });

    expect(startRunFn).toHaveBeenCalledTimes(1);
    expect(startRunFn).toHaveBeenCalledWith({
      userId: "owner",
      chatId: 7,
      trigger: "user",
      voice: true,
      backgroundPrompt: "Summarize my latest report",
    });
  });

  it("returns 409 on active run conflict, 502 on failed run, and 504 on timeout", async () => {
    const conflict = await startTestApp({ token: "t", startRunResult: null });
    const r409 = await fetch(`${conflict.baseUrl}/api/worker/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer t" },
      body: JSON.stringify({ prompt: "run" }),
    });
    expect(r409.status).toBe(409);

    const failed = await startTestApp({ token: "t", runStatus: "error", runError: "tool crashed" });
    const r502 = await fetch(`${failed.baseUrl}/api/worker/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer t" },
      body: JSON.stringify({ prompt: "run" }),
    });
    expect(r502.status).toBe(502);

    const hang = await startTestApp({ token: "t", runStatus: "hang" });
    const r504 = await fetch(`${hang.baseUrl}/api/worker/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer t" },
      body: JSON.stringify({ prompt: "run", maxWaitMs: 500 }),
    });
    expect(r504.status).toBe(504);
  });
});
