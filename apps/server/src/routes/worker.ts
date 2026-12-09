import crypto from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { Router, type IRouter, type RequestHandler } from "express";
import { db, messagesTable } from "@amuse/db";
import { subscribe } from "../agent/bus";
import { startRun } from "../agent/loop";
import { getMainChatId } from "../agent/workspace";
import { workerToken as configuredWorkerToken } from "../lib/config";
import { requireAuth, uid } from "./helpers";

const DEFAULT_MAX_WAIT_MS = 120_000;
const MAX_WAIT_MS_CAP = 300_000;
const MIN_WAIT_MS = 500;

export function verifyWorkerBearerToken(authHeader: string | undefined, expectedToken: string | undefined): boolean {
  if (!expectedToken || !authHeader) return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return false;
  const provided = match[1]!.trim();
  if (!provided) return false;
  const a = crypto.createHash("sha256").update(provided).digest();
  const b = crypto.createHash("sha256").update(expectedToken).digest();
  return crypto.timingSafeEqual(a, b);
}

export function extractWorkerPrompt(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const record = body as Record<string, unknown>;
  if (typeof record.prompt === "string" && record.prompt.trim()) {
    return record.prompt.trim();
  }
  if (!Array.isArray(record.messages)) return "";
  for (let i = record.messages.length - 1; i >= 0; i--) {
    const msg = record.messages[i];
    if (!msg || typeof msg !== "object") continue;
    const m = msg as Record<string, unknown>;
    if (m.role !== "user") continue;
    if (typeof m.content === "string" && m.content.trim()) {
      return m.content.trim();
    }
    if (Array.isArray(m.content)) {
      const joined = m.content
        .map((part) =>
          part && typeof part === "object" && (part as Record<string, unknown>).type === "text" ? String((part as Record<string, unknown>).text ?? "") : "",
        )
        .join(" ")
        .trim();
      if (joined) return joined;
    }
  }
  return "";
}

/** Normalize an agent reply into concise spoken prose suitable for WebRTC/wearable TTS. */
export function formatSpokenSummary(raw: string, maxChars = 600): string {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[#*_`~>]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "Done.";
  if (cleaned.length <= maxChars) return cleaned;
  const sliced = cleaned.slice(0, maxChars);
  const lastSentence = Math.max(sliced.lastIndexOf(". "), sliced.lastIndexOf("! "), sliced.lastIndexOf("? "));
  if (lastSentence > maxChars * 0.5) {
    return sliced.slice(0, lastSentence + 1).trim();
  }
  return sliced.trimEnd() + "…";
}

export interface WorkerRouterDeps {
  getToken?: () => string | undefined;
  authMiddleware?: RequestHandler;
  startRunFn?: typeof startRun;
  getMainChatIdFn?: typeof getMainChatId;
  subscribeFn?: typeof subscribe;
  fetchSummaryFn?: (chatId: number, runId: number) => Promise<string | null>;
}

async function defaultFetchSummary(chatId: number, runId: number): Promise<string | null> {
  const [row] = await db
    .select({ content: messagesTable.content })
    .from(messagesTable)
    .where(and(eq(messagesTable.chatId, chatId), eq(messagesTable.runId, runId), eq(messagesTable.role, "assistant")))
    .orderBy(desc(messagesTable.id))
    .limit(1);
  return row?.content?.trim() ?? null;
}

export function createWorkerRouter(deps: WorkerRouterDeps = {}): IRouter {
  const router: IRouter = Router();
  router.use(deps.authMiddleware ?? requireAuth);

  const getToken = deps.getToken ?? (() => configuredWorkerToken);
  const startRunFn = deps.startRunFn ?? startRun;
  const getMainChatIdFn = deps.getMainChatIdFn ?? getMainChatId;
  const subscribeFn = deps.subscribeFn ?? subscribe;
  const fetchSummaryFn = deps.fetchSummaryFn ?? defaultFetchSummary;

  router.post("/worker/v1/chat/completions", async (req, res) => {
    const expectedToken = getToken();
    if (!expectedToken) {
      res.status(503).json({ error: "Worker bridge is disabled (AMUSE_WORKER_TOKEN is not set)" });
      return;
    }
    if (!verifyWorkerBearerToken(req.headers.authorization, expectedToken)) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    const prompt = extractWorkerPrompt(req.body);
    if (!prompt) {
      res.status(400).json({ error: "A user message or prompt is required" });
      return;
    }

    const userId = uid(req);
    const bodyChatId = (req.body as Record<string, unknown> | undefined)?.chatId;
    const chatId = typeof bodyChatId === "number" && Number.isInteger(bodyChatId) && bodyChatId > 0 ? bodyChatId : await getMainChatIdFn(userId);

    const rawMaxWait = Number((req.body as Record<string, unknown> | undefined)?.maxWaitMs);
    const maxWaitMs = Number.isFinite(rawMaxWait) ? Math.max(MIN_WAIT_MS, Math.min(MAX_WAIT_MS_CAP, rawMaxWait)) : DEFAULT_MAX_WAIT_MS;

    let targetRunId: number | null = null;
    let settled = false;
    let resolveWait!: (outcome: { status: string; error?: string | null }) => void;
    const waitPromise = new Promise<{ status: string; error?: string | null }>((resolve) => {
      resolveWait = resolve;
    });

    const unsub = subscribeFn(userId, (ev) => {
      if (settled || ev?.type !== "run") return;
      const run = ev.run as { id?: number; status?: string; error?: string | null } | undefined;
      if (!run || targetRunId === null || run.id !== targetRunId) return;
      if (run.status === "done" || run.status === "error" || run.status === "failed" || run.status === "stopped") {
        settled = true;
        unsub();
        resolveWait({ status: run.status, error: run.error });
      }
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      unsub();
      resolveWait({ status: "timeout" });
    }, maxWaitMs);

    try {
      const run = await startRunFn({
        userId,
        chatId,
        trigger: "user",
        voice: true,
        backgroundPrompt: prompt,
      });

      if (!run) {
        settled = true;
        clearTimeout(timer);
        unsub();
        res.status(409).json({ error: "Another run is already active in this chat" });
        return;
      }

      targetRunId = run.id;
      const outcome = await waitPromise;
      clearTimeout(timer);

      if (outcome.status === "timeout") {
        res.status(504).json({ error: "Worker run timed out", runId: run.id, chatId });
        return;
      }
      if (outcome.status === "error" || outcome.status === "failed") {
        res.status(502).json({ error: outcome.error || "Worker run failed", runId: run.id, chatId });
        return;
      }

      const rawSummary = await fetchSummaryFn(chatId, run.id);
      const content = formatSpokenSummary(rawSummary ?? (outcome.status === "stopped" ? "Stopped." : "Done."));

      res.json({
        id: `amuse-run-${run.id}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: "amuse-worker",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content },
            finish_reason: "stop",
          },
        ],
        amuse: { runId: run.id, chatId, status: outcome.status },
      });
    } catch (err) {
      settled = true;
      clearTimeout(timer);
      unsub();
      res.status(500).json({ error: err instanceof Error ? err.message : "Worker dispatch failed" });
    }
  });

  return router;
}

export default createWorkerRouter();
