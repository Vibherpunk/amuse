import { and, desc, eq, inArray } from "drizzle-orm";
import OpenAI from "openai";
import { agentsTable, db, messagesTable, settingsTable, trackingItemsTable, voiceHeldResultsTable, workspaceFilesTable } from "@amuse/db";
import { voiceFailoverModels, voicePrewarmEnabled, voiceSnapshotMaxTokens } from "../lib/config";
import { chat, type LlmResult } from "../lib/llm";
import { logger } from "../lib/logger";
import { publish, subscribe } from "./bus";
import { isStalledPromiseReply } from "./robustness";
import { startRun } from "./loop";
import { memorySearchTool } from "./tools/memory";
import { obj, str, toOpenAITool, type ToolContext, type ToolDef } from "./tools/types";

type Msg = OpenAI.Chat.Completions.ChatCompletionMessageParam;

/** Approximate token count (4 chars ~= 1 token) used to enforce the <=400-token immutable snapshot cap. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** Truncate text cleanly to stay within maxTokens. */
export function clampToTokenBudget(text: string, maxTokens = voiceSnapshotMaxTokens): string {
  const maxChars = Math.max(120, maxTokens * 4);
  if (text.length <= maxChars) return text;
  const sliced = text.slice(0, maxChars);
  const lastBreak = Math.max(sliced.lastIndexOf("\n"), sliced.lastIndexOf(". "));
  const cut = lastBreak > maxChars * 0.6 ? sliced.slice(0, lastBreak + 1) : sliced;
  return cut.trimEnd() + "…";
}

/** Build an immutable <=400-token memory snapshot for Tier 1 voice KV-cache stability. */
export async function buildVoiceMemorySnapshot(userId: string, maxTokens = voiceSnapshotMaxTokens): Promise<string> {
  const [agent] = await db.select().from(agentsTable).where(eq(agentsTable.userId, userId));
  const [settings] = await db.select().from(settingsTable).where(eq(settingsTable.userId, userId));
  const files = await db
    .select({ path: workspaceFilesTable.path, content: workspaceFilesTable.content })
    .from(workspaceFilesTable)
    .where(and(eq(workspaceFilesTable.userId, userId), inArray(workspaceFilesTable.path, ["USER.md", "MEMORY.md"])));
  const tracking = await db
    .select({ kind: trackingItemsTable.kind, content: trackingItemsTable.content, dueText: trackingItemsTable.dueText })
    .from(trackingItemsTable)
    .where(and(eq(trackingItemsTable.userId, userId), eq(trackingItemsTable.status, "open")))
    .orderBy(desc(trackingItemsTable.id))
    .limit(5);

  const byPath = new Map(files.map((f) => [f.path, f.content.trim()]));
  const parts: string[] = [];
  if (agent?.name) parts.push(`Assistant: ${agent.name}${agent.vibe ? ` (${agent.vibe})` : ""}`);
  parts.push(`Timezone: ${settings?.timezone ?? "America/Los_Angeles"}`);
  const userMd = byPath.get("USER.md");
  if (userMd) parts.push(`User:\n${userMd.slice(0, 500)}`);
  const memMd = byPath.get("MEMORY.md");
  if (memMd) parts.push(`Memory:\n${memMd.slice(0, 600)}`);
  if (tracking.length > 0) {
    parts.push("Open items:\n" + tracking.map((t) => `- [${t.kind}] ${t.content}${t.dueText ? ` (${t.dueText})` : ""}`).join("\n"));
  }
  return clampToTokenBudget(parts.join("\n\n"), maxTokens);
}

export function buildTier1SystemPrompt(snapshot: string): string {
  return [
    "You are in a live, full-duplex voice conversation. Reply concisely in natural spoken prose (1-3 short sentences, no markdown, no bullet lists, no emojis).",
    "For quick memory lookups, current time, or saving a quick note, use your fast tools.",
    "For any multi-step research, web browsing, email, code, file work, or long task, call dispatch_background immediately and tell the user in one short sentence that you are starting it.",
    "Never promise to do something later without calling dispatch_background or a tool in the same turn.",
    snapshot ? `\nMemory snapshot:\n${snapshot}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export interface VoiceLaneDeps {
  chatFn?: typeof chat;
  startRunFn?: typeof startRun;
  buildSnapshotFn?: typeof buildVoiceMemorySnapshot;
  holdResultFn?: typeof holdVoiceResult;
  fetchLatestSummaryFn?: (chatId: number, runId: number) => Promise<string | null>;
}

export interface Tier1TurnResult {
  text: string;
  modelUsed: string;
  dispatchedRunId?: number;
  phantomRecovered?: boolean;
  failedOver?: boolean;
  spokenFailure?: boolean;
}

export interface VoiceSessionState {
  sessionId: string;
  userId: string;
  chatId: number;
  snapshot: string;
  systemPrompt: string;
  history: Msg[];
  connected: boolean;
  prewarmed: boolean;
}

/** Create the 4 fast Tier 1 tools (memory search, current time, quick note, Tier 2 background dispatch). */
export function buildVoiceFastTools(opts: { userId: string; chatId: number; startRunFn: typeof startRun; onDispatched: (runId: number) => void }): ToolDef[] {
  const voiceMemorySearch: ToolDef = {
    name: "voice_memory_search",
    skill: "Memory",
    status: "Checking memory",
    description: "Fast read-only search over personal memory, notes, and past chats.",
    parameters: obj({ query: str("Keywords to look up") }, ["query"]),
    async run(args, ctx) {
      return memorySearchTool.run(args, ctx);
    },
  };

  const voiceTimeNow: ToolDef = {
    name: "voice_time_now",
    skill: "Clock",
    status: "Checking time",
    description: "Get the current local date and time in the user's timezone.",
    parameters: obj({}),
    async run(_args, ctx) {
      const now = new Date();
      const formatted = now.toLocaleString("en-US", {
        timeZone: ctx.tz || "America/Los_Angeles",
        dateStyle: "full",
        timeStyle: "short",
      });
      return { iso: now.toISOString(), timezone: ctx.tz, local: formatted };
    },
  };

  const voiceQuickNote: ToolDef = {
    name: "voice_quick_note",
    skill: "Tracking",
    status: "Saving note",
    description: "Save a short todo, reminder, or question quickly.",
    parameters: obj({ content: str("Short note or reminder text"), dueText: str("Optional due date/time text") }, ["content"]),
    async run({ content, dueText }, ctx) {
      const text = String(content ?? "")
        .trim()
        .slice(0, 500);
      if (!text) return { error: "Note content is empty." };
      const [row] = await db
        .insert(trackingItemsTable)
        .values({
          userId: ctx.userId,
          kind: "todo",
          content: text,
          dueText: dueText ? String(dueText).slice(0, 120) : null,
          status: "open",
        })
        .returning({ id: trackingItemsTable.id, content: trackingItemsTable.content });
      return { ok: true, id: row?.id, content: row?.content ?? text };
    },
  };

  const dispatchBackground: ToolDef = {
    name: "dispatch_background",
    skill: "Background",
    status: "Starting background task",
    description: "Dispatch a multi-step, web, email, code, or research task to the full background worker.",
    parameters: obj({ task: str("Clear self-contained instruction for the background worker") }, ["task"]),
    async run({ task }) {
      const prompt = String(task ?? "").trim();
      if (!prompt) return { error: "Task instruction is empty." };
      const run = await opts.startRunFn({
        userId: opts.userId,
        chatId: opts.chatId,
        trigger: "user",
        voice: true,
        backgroundPrompt: prompt,
      });
      if (!run) return { ok: false, error: "Another background run is already active in this chat." };
      opts.onDispatched(run.id);
      return { ok: true, runId: run.id };
    },
  };

  return [voiceMemorySearch, voiceTimeNow, voiceQuickNote, dispatchBackground];
}

export async function createVoiceSession(userId: string, chatId: number, sessionId: string, deps: VoiceLaneDeps = {}): Promise<VoiceSessionState> {
  const buildSnapshot = deps.buildSnapshotFn ?? buildVoiceMemorySnapshot;
  const snapshot = await buildSnapshot(userId, voiceSnapshotMaxTokens);
  const systemPrompt = buildTier1SystemPrompt(snapshot);
  return {
    sessionId,
    userId,
    chatId,
    snapshot,
    systemPrompt,
    history: [],
    connected: true,
    prewarmed: false,
  };
}

/** Pre-warm the local KV cache with the immutable Tier 1 system prompt + memory snapshot. */
export async function prewarmVoiceSession(session: VoiceSessionState, deps: VoiceLaneDeps = {}): Promise<boolean> {
  if (!voicePrewarmEnabled || session.prewarmed) return false;
  const chatFn = deps.chatFn ?? chat;
  try {
    await chatFn({
      model: voiceFailoverModels[0]!,
      effort: "none",
      maxTokens: 1,
      messages: [
        { role: "system", content: session.systemPrompt },
        { role: "user", content: "Ready." },
      ],
    });
    session.prewarmed = true;
    return true;
  } catch (err) {
    logger.debug({ err }, "voice KV prewarm skipped");
    return false;
  }
}

/** Run a Tier 1 fast-talker turn with effort: "none", 3-tier failover, spoken failure notice, and phantom-promise recovery. */
export async function runTier1VoiceTurn(
  session: VoiceSessionState,
  userText: string,
  opts: {
    signal?: { stopped: boolean };
    onDelta?: (delta: string) => void;
    models?: string[];
  } = {},
  deps: VoiceLaneDeps = {},
): Promise<Tier1TurnResult> {
  const chatFn = deps.chatFn ?? chat;
  const startRunFn = deps.startRunFn ?? startRun;
  const models = opts.models?.length ? opts.models : voiceFailoverModels;

  let dispatchedRunId: number | undefined;
  const tools = buildVoiceFastTools({
    userId: session.userId,
    chatId: session.chatId,
    startRunFn,
    onDispatched: (id) => {
      dispatchedRunId = id;
    },
  });
  const openAITools = tools.map(toOpenAITool);
  const toolMap = new Map(tools.map((t) => [t.name, t]));
  let tz = "America/Los_Angeles";
  try {
    const [settings] = await db.select({ timezone: settingsTable.timezone }).from(settingsTable).where(eq(settingsTable.userId, session.userId));
    if (settings?.timezone) tz = settings.timezone;
  } catch {}

  const turnMessages: Msg[] = [{ role: "system", content: session.systemPrompt }, ...session.history.slice(-12), { role: "user", content: userText }];

  let lastErr: unknown = null;
  let modelUsed = models[0]!;
  let failedOver = false;
  let usedAnyTool = false;
  let finalText = "";

  for (let mIdx = 0; mIdx < models.length; mIdx++) {
    if (opts.signal?.stopped) break;
    const candidateModel = models[mIdx]!;
    if (mIdx > 0) failedOver = true;

    try {
      const localMsgs: Msg[] = [...turnMessages];
      // Up to 2 tool-call rounds in Tier 1 to keep latency low.
      for (let step = 0; step < 3; step++) {
        if (opts.signal?.stopped) break;
        const result: LlmResult = await chatFn({
          model: candidateModel,
          effort: "none",
          maxTokens: 320,
          messages: localMsgs,
          tools: openAITools,
          onText: opts.onDelta,
          signal: opts.signal,
        });

        if (opts.signal?.stopped) {
          modelUsed = candidateModel;
          finalText = result.text;
          break;
        }

        if (!result.toolCalls.length) {
          modelUsed = candidateModel;
          finalText = result.text.trim();
          break;
        }

        usedAnyTool = true;
        localMsgs.push({
          role: "assistant",
          content: result.text || null,
          tool_calls: result.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function" as const,
            function: { name: tc.name, arguments: tc.args },
          })),
        });

        const ctx: ToolContext = {
          userId: session.userId,
          chatId: session.chatId,
          runId: 0,
          depth: 0,
          tz,
          trigger: "user",
          signal: opts.signal ?? { stopped: false },
          setStatus: async () => {},
          activity: async () => {},
          addParts: () => {},
          usage: async () => {},
        };

        for (const tc of result.toolCalls) {
          const tool = toolMap.get(tc.name);
          let out: unknown;
          if (!tool) {
            out = { error: `Unknown voice tool: ${tc.name}` };
          } else {
            try {
              const parsed = JSON.parse(tc.args || "{}");
              out = await tool.run(parsed, ctx);
            } catch (e) {
              out = { error: (e as Error).message };
            }
          }
          localMsgs.push({
            role: "tool",
            tool_call_id: tc.id,
            content: JSON.stringify(out),
          });
        }
      }

      if (opts.signal?.stopped) {
        return { text: finalText, modelUsed, dispatchedRunId, failedOver };
      }

      if (finalText) {
        // Off-pipeline phantom-promise recovery: if Tier 1 promised action without running any tool, dispatch Tier 2.
        let phantomRecovered = false;
        if (!usedAnyTool && !dispatchedRunId && isStalledPromiseReply(finalText)) {
          const run = await startRunFn({
            userId: session.userId,
            chatId: session.chatId,
            trigger: "user",
            voice: true,
            backgroundPrompt: `Voice follow-through for user request: "${userText}" (assistant replied: "${finalText}")`,
          });
          if (run) {
            dispatchedRunId = run.id;
            phantomRecovered = true;
          }
        }

        session.history.push({ role: "user", content: userText }, { role: "assistant", content: finalText });
        return { text: finalText, modelUsed, dispatchedRunId, phantomRecovered, failedOver };
      }
    } catch (err) {
      lastErr = err;
      logger.warn({ err, model: candidateModel, tier: mIdx + 1 }, "Tier 1 voice model failed");
    }
  }

  if (opts.signal?.stopped) {
    return { text: "", modelUsed, dispatchedRunId, failedOver };
  }

  logger.error({ err: lastErr }, "All 3 Tier 1 voice model tiers failed");
  const spokenAnnouncement = "I'm having trouble reaching my voice model right now. Please try again in a moment.";
  return {
    text: spokenAnnouncement,
    modelUsed,
    failedOver,
    spokenFailure: true,
  };
}

/** Persist an undelivered Tier 2 background result when the voice WebSocket disconnected. */
export async function holdVoiceResult(userId: string, chatId: number, sessionId: string, runId: number | null, summary: string) {
  const [row] = await db
    .insert(voiceHeldResultsTable)
    .values({
      userId,
      chatId,
      runId,
      sessionId,
      summary,
      status: "pending",
    })
    .returning();
  return row;
}

/** Fetch and mark pending held results as delivered on reconnect. */
export async function drainHeldVoiceResults(userId: string) {
  const pending = await db
    .select()
    .from(voiceHeldResultsTable)
    .where(and(eq(voiceHeldResultsTable.userId, userId), eq(voiceHeldResultsTable.status, "pending")))
    .orderBy(voiceHeldResultsTable.createdAt);
  if (pending.length === 0) return [];
  const ids = pending.map((r) => r.id);
  await db.update(voiceHeldResultsTable).set({ status: "delivered", deliveredAt: new Date() }).where(inArray(voiceHeldResultsTable.id, ids));
  return pending;
}

/** Watch a Tier 2 background run; deliver live if connected, else persist to voice_held_results. */
export function watchTier2Run(session: VoiceSessionState, runId: number, onLiveResult: (summary: string) => void, deps: VoiceLaneDeps = {}): () => void {
  let settled = false;
  const holdFn = deps.holdResultFn ?? holdVoiceResult;
  const fetchSummaryFn =
    deps.fetchLatestSummaryFn ??
    (async (chatId: number, rId: number) => {
      try {
        const [latestMsg] = await db
          .select({ content: messagesTable.content })
          .from(messagesTable)
          .where(and(eq(messagesTable.chatId, chatId), eq(messagesTable.runId, rId), eq(messagesTable.role, "assistant")))
          .orderBy(desc(messagesTable.id))
          .limit(1);
        return latestMsg?.content?.trim() ?? null;
      } catch {
        return null;
      }
    });
  const unsub = subscribe(session.userId, async (ev) => {
    if (settled) return;
    const run = ev?.type === "run" ? (ev.run as { id?: number; status?: string; error?: string | null } | undefined) : undefined;
    if (run && run.id === runId && (run.status === "done" || run.status === "failed")) {
      settled = true;
      unsub();
      try {
        const fetched = await fetchSummaryFn(session.chatId, runId);
        const summary = fetched || (run.status === "done" ? "Your background task finished." : `Background task failed: ${run.error ?? "unknown error"}`);
        if (session.connected) {
          onLiveResult(summary);
        } else {
          await holdFn(session.userId, session.chatId, session.sessionId, runId, summary);
        }
        publish(session.userId, { type: "voice_background_settled", runId, held: !session.connected });
      } catch (err) {
        logger.warn({ err, runId }, "watchTier2Run settlement failed");
      }
    }
  });
  return () => {
    settled = true;
    unsub();
  };
}
