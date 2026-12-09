import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { parseSpeechProtocol, parseVoiceFailoverModels } from "../src/lib/config";
import { createVibherpunkMlxProvider, pcm16ToWav, trimSilencePcm16, wavToPcm16, type SpeechProvider } from "../src/lib/speechProvider";
import {
  buildTier1SystemPrompt,
  buildVoiceFastTools,
  clampToTokenBudget,
  estimateTokens,
  prewarmVoiceSession,
  runTier1VoiceTurn,
  type VoiceSessionState,
} from "../src/agent/voiceLane";
import { attachVoiceWebSocket, isAllowedWsUpgrade } from "../src/routes/voiceWs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

function makePcm(samples: number[]): Buffer {
  const buf = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) buf.writeInt16LE(samples[i]!, i * 2);
  return buf;
}

describe("pluggable speech providers (AMUSE_SPEECH_PROTOCOL)", () => {
  const servers: http.Server[] = [];
  afterEach(async () => {
    for (const s of servers.splice(0)) {
      s.closeAllConnections?.();
      await new Promise<void>((r) => s.close(() => r()));
    }
  });

  it("parses AMUSE_SPEECH_PROTOCOL with openai fallback and 3-tier failover list", () => {
    expect(parseSpeechProtocol(undefined)).toBe("openai");
    expect(parseSpeechProtocol("OPENAI")).toBe("openai");
    expect(parseSpeechProtocol("vibherpunk-mlx")).toBe("vibherpunk-mlx");
    expect(parseSpeechProtocol("unknown-proto")).toBe("openai");
    expect(parseVoiceFailoverModels("m1, m2, m3, m4")).toEqual(["m1", "m2", "m3"]);
  });

  it("trims leading and trailing silence from 24 kHz int16 PCM while preserving active audio", () => {
    const silent = new Array(500).fill(10);
    const active = [1200, -1500, 2000, -1800];
    const pcm = makePcm([...silent, ...active, ...silent]);
    const trimmed = trimSilencePcm16(pcm, 180, 10);
    expect(trimmed.length).toBeLessThan(pcm.length);
    expect(trimmed.length).toBe((10 + active.length + 10) * 2);
    expect(trimSilencePcm16(makePcm(silent), 180, 10).length).toBe(0);
  });

  it("round-trips 24 kHz int16 PCM through WAV headers", () => {
    const pcm = makePcm([500, -500, 1200, -1200]);
    const wav = pcm16ToWav(pcm, 24000, 1);
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    const parsed = wavToPcm16(wav);
    expect(parsed.sampleRate).toBe(24000);
    expect(parsed.pcm.equals(pcm)).toBe(true);
  });

  it("supports vibherpunk-mlx /transcribe, /synth PCM streaming with silence trim, and zero-audio retry", async () => {
    let synthCalls = 0;
    const srv = http.createServer((req, res) => {
      if (req.url === "/transcribe" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ text: "  hello from mlx  " }));
        return;
      }
      if (req.url === "/synth" && req.method === "POST") {
        synthCalls += 1;
        res.writeHead(200, { "content-type": "application/octet-stream" });
        if (synthCalls === 1) {
          // First call returns all-silence PCM -> triggers zero-audio retry.
          res.end(makePcm(new Array(200).fill(0)));
          return;
        }
        const leadSilence = makePcm(new Array(400).fill(0));
        const speech = makePcm([1500, -1500, 2200, -2200, 1800]);
        const tailSilence = makePcm(new Array(400).fill(0));
        res.end(Buffer.concat([leadSilence, speech, tailSilence]));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    servers.push(srv);
    const { port } = srv.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;

    const provider = createVibherpunkMlxProvider({
      transcribeUrl: base,
      synthUrl: base,
      trimSilence: true,
    });

    const transcript = await provider.transcribe(Buffer.from("webm-bytes"), { mime: "audio/webm" });
    expect(transcript).toBe("hello from mlx");

    const chunks: Buffer[] = [];
    for await (const c of provider.synthesizePcmStream("Hi there")) chunks.push(c);
    const out = Buffer.concat(chunks);
    expect(synthCalls).toBe(2); // zero-audio retry fired once
    expect(out.length).toBeGreaterThan(0);
    expect(out.length).toBeLessThan((400 + 5 + 400) * 2);
  });
});

describe("two-tier voice lane and migration 0005", () => {
  it("enforces <=400-token immutable snapshot budget and KV prewarm with effort: none", async () => {
    const longText = "Fact about user project and preferences. ".repeat(120);
    const bounded = clampToTokenBudget(longText, 400);
    expect(estimateTokens(bounded)).toBeLessThanOrEqual(401);

    const chatFn = vi.fn().mockResolvedValue({ text: "ok", toolCalls: [], tokensIn: 10, tokensOut: 1, reasoning: [] });
    const session: VoiceSessionState = {
      sessionId: "s1",
      userId: "owner",
      chatId: 1,
      snapshot: bounded,
      systemPrompt: buildTier1SystemPrompt(bounded),
      history: [],
      connected: true,
      prewarmed: false,
    };

    const warmed = await prewarmVoiceSession(session, { chatFn: chatFn as any });
    expect(warmed).toBe(true);
    expect(session.prewarmed).toBe(true);
    expect(chatFn).toHaveBeenCalledWith(expect.objectContaining({ effort: "none", maxTokens: 1 }));
  });

  it("exposes 4 fast tools and dispatches Tier 2 background runs", async () => {
    const startRunFn = vi.fn().mockResolvedValue({ id: 42 });
    let dispatched: number | undefined;
    const tools = buildVoiceFastTools({
      userId: "owner",
      chatId: 7,
      startRunFn: startRunFn as any,
      onDispatched: (id) => {
        dispatched = id;
      },
    });
    expect(tools.map((t) => t.name)).toEqual(["voice_memory_search", "voice_time_now", "voice_quick_note", "dispatch_background"]);
    const dispatchTool = tools.find((t) => t.name === "dispatch_background")!;
    const res = (await dispatchTool.run({ task: "Research flights" }, {} as any)) as { ok: boolean; runId: number };
    expect(res).toEqual({ ok: true, runId: 42 });
    expect(dispatched).toBe(42);
    expect(startRunFn).toHaveBeenCalledWith(expect.objectContaining({ userId: "owner", chatId: 7, voice: true, backgroundPrompt: "Research flights" }));
  });

  it("handles 3-tier failover, spoken failure announcement, and phantom-promise recovery", async () => {
    const session: VoiceSessionState = {
      sessionId: "s2",
      userId: "owner",
      chatId: 1,
      snapshot: "Assistant: Pip",
      systemPrompt: buildTier1SystemPrompt("Assistant: Pip"),
      history: [],
      connected: true,
      prewarmed: true,
    };

    // 1. 3-tier failover succeeds on tier 3
    let calls = 0;
    const failoverChat = vi.fn().mockImplementation(async () => {
      calls += 1;
      if (calls < 3) throw new Error(`tier ${calls} down`);
      return { text: "All good now.", toolCalls: [], tokensIn: 5, tokensOut: 3, reasoning: [] };
    });
    const r1 = await runTier1VoiceTurn(session, "Hey", { models: ["m1", "m2", "m3"] }, { chatFn: failoverChat as any });
    expect(r1.failedOver).toBe(true);
    expect(r1.modelUsed).toBe("m3");
    expect(r1.text).toBe("All good now.");

    // 2. All 3 fail -> spoken failure announcement
    const alwaysFail = vi.fn().mockRejectedValue(new Error("offline"));
    const r2 = await runTier1VoiceTurn(session, "Hey again", { models: ["m1", "m2", "m3"] }, { chatFn: alwaysFail as any });
    expect(r2.spokenFailure).toBe(true);
    expect(r2.text).toMatch(/trouble reaching/i);

    // 3. Phantom-promise recovery dispatches Tier 2
    const promiseChat = vi.fn().mockResolvedValue({
      text: "I'll check on that right away and get back to you.",
      toolCalls: [],
      tokensIn: 5,
      tokensOut: 10,
      reasoning: [],
    });
    const startRunFn = vi.fn().mockResolvedValue({ id: 99 });
    const r3 = await runTier1VoiceTurn(
      session,
      "Check my email for the flight receipt",
      { models: ["m1"] },
      { chatFn: promiseChat as any, startRunFn: startRunFn as any },
    );
    expect(r3.phantomRecovered).toBe(true);
    expect(r3.dispatchedRunId).toBe(99);
  });

  it("includes Postgres voice_held_results migration 0005 and journal entry", () => {
    const sqlPath = path.join(REPO_ROOT, "lib/db/migrations/0005_voice_held_results.sql");
    const journalPath = path.join(REPO_ROOT, "lib/db/migrations/meta/_journal.json");
    expect(fs.existsSync(sqlPath)).toBe(true);
    const sql = fs.readFileSync(sqlPath, "utf8");
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS "voice_held_results"/);
    expect(sql).toMatch(/"session_id"/);
    expect(sql).toMatch(/"delivered_at"/);
    const journal = JSON.parse(fs.readFileSync(journalPath, "utf8")) as { entries: Array<{ idx: number; tag: string }> };
    expect(journal.entries.some((e) => e.idx === 5 && e.tag === "0005_voice_held_results")).toBe(true);
  });
});

describe("full-duplex /api/voice/ws WebSocket transport and barge-in", () => {
  const servers: http.Server[] = [];
  afterEach(async () => {
    for (const s of servers.splice(0)) {
      s.closeAllConnections?.();
      await new Promise<void>((r) => s.close(() => r()));
    }
  });

  it("enforces localOnlyGuard host and origin rules on WS upgrade", () => {
    expect(isAllowedWsUpgrade({ headers: { host: "localhost:3000" } } as any, [])).toEqual({ ok: true });
    expect(isAllowedWsUpgrade({ headers: { host: "evil.example:3000" } } as any, []).ok).toBe(false);
    expect(isAllowedWsUpgrade({ headers: { host: "localhost:3000", origin: "https://evil.example" } } as any, []).ok).toBe(false);
    expect(isAllowedWsUpgrade({ headers: { host: "my-box.local:3000", origin: "http://my-box.local:3000" } } as any, ["my-box.local"])).toEqual({
      ok: true,
    });
  });

  it("rejects unauthorized WS upgrade and supports duplex TTS streaming + true barge-in cancellation", async () => {
    let ttsAborted = false;
    const mockProvider: SpeechProvider = {
      protocol: "vibherpunk-mlx",
      async transcribe() {
        return "Stop talking";
      },
      async synthesizeWav() {
        return Buffer.alloc(44);
      },
      async *synthesizePcmStream(_text, opts) {
        yield makePcm([1000, -1000, 1000]);
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 400);
          opts?.signal?.addEventListener(
            "abort",
            () => {
              ttsAborted = true;
              clearTimeout(t);
              resolve();
            },
            { once: true },
          );
        });
        if (!opts?.signal?.aborted) yield makePcm([2000, -2000]);
      },
      async warm() {},
    };

    const server = http.createServer();
    attachVoiceWebSocket(server, {
      speechProvider: mockProvider,
      voiceLaneDeps: {
        buildSnapshotFn: async () => "Assistant: Pip",
        chatFn: async () => ({ text: "Hello there, streaming audio now.", toolCalls: [], tokensIn: 5, tokensOut: 6, reasoning: [] }),
      },
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    servers.push(server);
    const { port } = server.address() as { port: number };

    // 1. Disallowed origin is rejected with 403
    await expect(
      new Promise<void>((resolve, reject) => {
        const badWs = new WebSocket(`ws://127.0.0.1:${port}/api/voice/ws`, { origin: "https://evil.example" });
        badWs.on("open", () => {
          badWs.close();
          resolve();
        });
        badWs.on("error", reject);
      }),
    ).rejects.toBeDefined();

    // 2. Authorized client connects, pings, streams TTS over WS, and triggers barge-in mid-TTS
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/voice/ws`, { origin: `http://127.0.0.1:${port}` });
    await new Promise<void>((r) => ws.on("open", () => r()));

    const receivedJson: any[] = [];
    let binaryFrames = 0;
    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        binaryFrames += 1;
        // Immediately barge-in upon receiving the first PCM audio frame
        ws.send(JSON.stringify({ type: "barge_in" }));
      } else {
        receivedJson.push(JSON.parse(String(data)));
      }
    });

    ws.send(JSON.stringify({ type: "ping" }));
    await vi.waitFor(() => expect(receivedJson.some((m) => m.type === "pong")).toBe(true));

    ws.send(JSON.stringify({ type: "start", chatId: 1, voice: "alloy" }));
    await vi.waitFor(() => expect(receivedJson.some((m) => m.type === "ready")).toBe(true));

    ws.send(JSON.stringify({ type: "utterance_end", audio: Buffer.from("webm").toString("base64"), mime: "audio/webm" }));
    await vi.waitFor(() => expect(receivedJson.some((m) => m.type === "barge_in_ack")).toBe(true));
    await vi.waitFor(() => expect(ttsAborted).toBe(true));

    expect(receivedJson.some((m) => m.type === "transcript" && m.text === "Stop talking")).toBe(true);
    expect(binaryFrames).toBe(1); // second PCM frame was cancelled by barge-in

    ws.close();
  });

  it("keeps watchTier2Run subscribed across WS disconnect so held results persist", async () => {
    const { publish } = await import("../src/agent/bus");
    const { watchTier2Run } = await import("../src/agent/voiceLane");
    const session: VoiceSessionState = {
      sessionId: "s-disconnect",
      userId: "owner-disconnect",
      chatId: 1,
      snapshot: "Assistant: Pip",
      systemPrompt: buildTier1SystemPrompt("Assistant: Pip"),
      history: [],
      connected: true,
      prewarmed: true,
    };
    const onLive = vi.fn();
    const holdResultFn = vi.fn().mockResolvedValue({ id: 1 });
    watchTier2Run(session, 555, onLive, {
      fetchLatestSummaryFn: async () => "Flight booked for Tuesday.",
      holdResultFn: holdResultFn as any,
    });
    // Simulate WS disconnect before Tier 2 settles
    session.connected = false;
    // Publish run completion; watchTier2Run must remain active and call holdResultFn (not onLive)
    publish("owner-disconnect", { type: "run", run: { id: 555, status: "done" } });
    await vi.waitFor(() => expect(holdResultFn).toHaveBeenCalledWith("owner-disconnect", 1, "s-disconnect", 555, "Flight booked for Tuesday."));
    expect(onLive).not.toHaveBeenCalled();
  });

  it("supports opt-in noTts on start and text_turn, per-turn overrides, and barge-in cancellation", async () => {
    const synthSpy = vi.fn();
    const mockProvider: SpeechProvider = {
      protocol: "vibherpunk-mlx",
      async transcribe() {
        return "";
      },
      async synthesizeWav() {
        return Buffer.alloc(44);
      },
      async *synthesizePcmStream(text) {
        synthSpy(text);
        yield makePcm([900, -900]);
      },
      async warm() {},
    };

    const chatFn = vi.fn().mockImplementation(async (args: { maxTokens?: number; onText?: (d: string) => void; signal?: { stopped: boolean } }) => {
      if (args.maxTokens === 1) return { text: "ok", toolCalls: [], tokensIn: 1, tokensOut: 1, reasoning: [] };
      const lastMsg = String((args as any).messages?.at(-1)?.content ?? "");
      if (lastMsg === "Hold for barge-in") {
        args.onText?.("First clause. ");
        await new Promise<void>((resolve) => {
          const iv = setInterval(() => {
            if (args.signal?.stopped) {
              clearInterval(iv);
              resolve();
            }
          }, 10);
          setTimeout(() => {
            clearInterval(iv);
            resolve();
          }, 500);
        });
        return { text: "First clause. Second clause.", toolCalls: [], tokensIn: 5, tokensOut: 6, reasoning: [] };
      }
      args.onText?.("Hello ");
      args.onText?.("from Tier 1.");
      return { text: "Hello from Tier 1.", toolCalls: [], tokensIn: 5, tokensOut: 4, reasoning: [] };
    });

    const server = http.createServer();
    attachVoiceWebSocket(server, {
      speechProvider: mockProvider,
      voiceLaneDeps: {
        buildSnapshotFn: async () => "Assistant: Pip",
        chatFn: chatFn as any,
      },
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    servers.push(server);
    const { port } = server.address() as { port: number };

    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/voice/ws`, { origin: `http://127.0.0.1:${port}` });
    await new Promise<void>((r) => ws.on("open", () => r()));

    const receivedJson: any[] = [];
    let binaryFrames = 0;
    ws.on("message", (data, isBinary) => {
      if (isBinary) binaryFrames += 1;
      else receivedJson.push(JSON.parse(String(data)));
    });

    // 1. Session-level noTts: true skips server TTS while streaming text_delta + turn_done
    ws.send(JSON.stringify({ type: "start", chatId: 1, voice: "alloy", noTts: true }));
    await vi.waitFor(() => expect(receivedJson.some((m) => m.type === "ready" && m.noTts === true)).toBe(true));

    ws.send(JSON.stringify({ type: "text_turn", text: "Hi there" }));
    await vi.waitFor(() => expect(receivedJson.some((m) => m.type === "turn_done" && m.text === "Hello from Tier 1.")).toBe(true));

    const deltas = receivedJson.filter((m) => m.type === "text_delta").map((m) => m.delta);
    expect(deltas).toEqual(["Hello ", "from Tier 1."]);
    expect(receivedJson.some((m) => m.type === "tts_start" || m.type === "tts_end")).toBe(false);
    expect(binaryFrames).toBe(0);
    expect(synthSpy).not.toHaveBeenCalled();

    // 2. Per-turn noTts: false overrides session noTts: true and emits TTS PCM
    receivedJson.length = 0;
    ws.send(JSON.stringify({ type: "text_turn", text: "Speak this one", noTts: false }));
    await vi.waitFor(() => expect(receivedJson.some((m) => m.type === "turn_done")).toBe(true));
    expect(receivedJson.some((m) => m.type === "tts_start")).toBe(true);
    expect(receivedJson.some((m) => m.type === "tts_end")).toBe(true);
    expect(binaryFrames).toBe(1);
    expect(synthSpy).toHaveBeenCalledTimes(1);

    // 3. barge_in during noTts: true text_turn cancels Tier 1 and suppresses turn_done
    receivedJson.length = 0;
    ws.send(JSON.stringify({ type: "text_turn", text: "Hold for barge-in", noTts: true }));
    await vi.waitFor(() => expect(receivedJson.some((m) => m.type === "text_delta" && m.delta === "First clause. ")).toBe(true));
    ws.send(JSON.stringify({ type: "barge_in" }));
    await vi.waitFor(() => expect(receivedJson.some((m) => m.type === "barge_in_ack")).toBe(true));
    await new Promise((r) => setTimeout(r, 40));
    expect(receivedJson.some((m) => m.type === "turn_done")).toBe(false);

    ws.close();
  });
});
