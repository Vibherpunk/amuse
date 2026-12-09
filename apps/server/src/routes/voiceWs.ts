import crypto from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { db, messagesTable } from "@amuse/db";
import { allowedHosts, speechSampleRate } from "../lib/config";
import { logger } from "../lib/logger";
import { getSpeechProvider } from "../lib/speechProvider";
import { OWNER_ID } from "../middlewares/owner";
import {
  createVoiceSession,
  drainHeldVoiceResults,
  prewarmVoiceSession,
  runTier1VoiceTurn,
  watchTier2Run,
  type VoiceLaneDeps,
  type VoiceSessionState,
} from "../agent/voiceLane";

const DEFAULT_LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const hostnameOf = (host: string) => host.trim().toLowerCase().replace(/:\d+$/, "");

/** Validate Host and Origin headers for WebSocket upgrades using the same localOnlyGuard rules. */
export function isAllowedWsUpgrade(req: IncomingMessage, extraHosts: Iterable<string> = allowedHosts): { ok: true } | { ok: false; reason: string } {
  const localHosts = new Set(DEFAULT_LOCAL_HOSTS);
  for (const h of extraHosts) {
    const clean = hostnameOf(h);
    if (clean && clean !== "*" && !/[\s/]/.test(clean)) localHosts.add(clean);
  }
  const host = String(req.headers.host ?? "");
  if (!localHosts.has(hostnameOf(host))) {
    return { ok: false, reason: "Host not allowed" };
  }
  const origin = req.headers.origin;
  if (origin) {
    let sameOrigin = false;
    try {
      sameOrigin = new URL(origin).host.toLowerCase() === host.toLowerCase();
    } catch {}
    if (!sameOrigin) return { ok: false, reason: "Cross-origin WebSocket rejected" };
  }
  return { ok: true };
}

type ClientMsg =
  | { type: "start"; chatId?: number; voice?: string; noTts?: boolean }
  | { type: "utterance_end"; audio?: string; mime?: string; voice?: string }
  | { type: "text_turn"; text: string; voice?: string; noTts?: boolean }
  | { type: "barge_in" }
  | { type: "ping" };

export function attachVoiceWebSocket(
  server: Server,
  opts: {
    extraAllowedHosts?: Iterable<string>;
    speechProvider?: ReturnType<typeof getSpeechProvider>;
    voiceLaneDeps?: VoiceLaneDeps;
  } = {},
) {
  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const pathname = (req.url ?? "").split("?")[0];
    if (pathname !== "/api/voice/ws") return;

    const guard = isAllowedWsUpgrade(req, opts.extraAllowedHosts ?? allowedHosts);
    if (!guard.ok) {
      socket.write(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${guard.reason}`);
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws: WebSocket) => {
    const sessionId = crypto.randomUUID();
    let session: VoiceSessionState | null = null;
    let voiceName = "alloy";
    let sessionNoTts = false;
    let turnCounter = 0;
    let activeTurnSignal: { stopped: boolean } | null = null;
    let activeTtsAbort: AbortController | null = null;
    let audioBuffers: Buffer[] = [];

    const sendJson = (payload: Record<string, unknown>) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
    };

    /** Cancel any active Tier 1 generation and active TTS synthesis/streaming immediately. */
    const cancelActiveTurn = () => {
      if (activeTurnSignal) activeTurnSignal.stopped = true;
      if (activeTtsAbort) activeTtsAbort.abort();
      activeTurnSignal = null;
      activeTtsAbort = null;
      turnCounter += 1;
    };

    const runTurnFromText = async (userText: string, voice: string, noTts = sessionNoTts) => {
      if (!session) return;
      cancelActiveTurn();
      const myTurn = turnCounter;
      const signal = { stopped: false };
      const ttsAbort = new AbortController();
      activeTurnSignal = signal;
      activeTtsAbort = ttsAbort;

      try {
        const res = await runTier1VoiceTurn(
          session,
          userText,
          {
            signal,
            onDelta: (delta) => {
              if (!signal.stopped && turnCounter === myTurn) sendJson({ type: "text_delta", turnId: myTurn, delta });
            },
          },
          opts.voiceLaneDeps,
        );

        if (signal.stopped || turnCounter !== myTurn) return;

        if (res.dispatchedRunId) {
          // Leave watcher subscribed across WS disconnect so watchTier2Run persists to voice_held_results.
          watchTier2Run(session, res.dispatchedRunId, (summary) => {
            sendJson({ type: "background_result", runId: res.dispatchedRunId, summary });
          });
        }

        if (res.text && !noTts) {
          const provider = opts.speechProvider ?? getSpeechProvider();
          sendJson({ type: "tts_start", turnId: myTurn, sampleRate: speechSampleRate });
          try {
            for await (const pcmChunk of provider.synthesizePcmStream(res.text, { voice, signal: ttsAbort.signal })) {
              if (signal.stopped || ttsAbort.signal.aborted || turnCounter !== myTurn) break;
              if (ws.readyState === WebSocket.OPEN && pcmChunk.length > 0) {
                ws.send(pcmChunk);
              }
            }
          } catch (ttsErr) {
            if (!ttsAbort.signal.aborted && !signal.stopped) {
              logger.warn({ err: ttsErr }, "voice WS TTS stream failed");
              sendJson({ type: "error", message: (ttsErr as Error).message, spoken: false });
            }
          } finally {
            if (!signal.stopped && turnCounter === myTurn) sendJson({ type: "tts_end", turnId: myTurn });
          }
        }

        if (!signal.stopped && turnCounter === myTurn) {
          try {
            await db.insert(messagesTable).values([
              { userId: session.userId, chatId: session.chatId, role: "user", content: userText, parts: [] },
              { userId: session.userId, chatId: session.chatId, role: "assistant", content: res.text, parts: [] },
            ]);
          } catch {}
          sendJson({
            type: "turn_done",
            turnId: myTurn,
            text: res.text,
            modelUsed: res.modelUsed,
            dispatchedRunId: res.dispatchedRunId ?? null,
            spokenFailure: !!res.spokenFailure,
          });
        }
      } catch (err) {
        if (!signal.stopped && turnCounter === myTurn) {
          const msg = (err as Error).message || "Voice turn failed";
          sendJson({ type: "error", message: msg, spoken: false });
        }
      } finally {
        if (activeTurnSignal === signal) activeTurnSignal = null;
        if (activeTtsAbort === ttsAbort) activeTtsAbort = null;
      }
    };

    ws.on("message", async (raw, isBinary) => {
      if (isBinary) {
        audioBuffers.push(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
        return;
      }
      let msg: ClientMsg;
      try {
        msg = JSON.parse(String(raw)) as ClientMsg;
      } catch {
        sendJson({ type: "error", message: "Invalid JSON control frame" });
        return;
      }

      if (msg.type === "ping") {
        sendJson({ type: "pong" });
        return;
      }

      if (msg.type === "barge_in") {
        cancelActiveTurn();
        audioBuffers = [];
        sendJson({ type: "barge_in_ack", turnId: turnCounter });
        return;
      }

      if (msg.type === "start") {
        const chatId = Number(msg.chatId) || 1;
        voiceName = msg.voice || "alloy";
        sessionNoTts = msg.noTts === true;
        session = await createVoiceSession(OWNER_ID, chatId, sessionId, opts.voiceLaneDeps);
        void prewarmVoiceSession(session, opts.voiceLaneDeps);
        const heldResults = await drainHeldVoiceResults(OWNER_ID).catch(() => []);
        sendJson({
          type: "ready",
          sessionId,
          sampleRate: speechSampleRate,
          noTts: sessionNoTts,
          heldResults: heldResults.map((h) => ({ id: h.id, runId: h.runId, summary: h.summary })),
        });
        return;
      }

      if (!session) {
        session = await createVoiceSession(OWNER_ID, 1, sessionId, opts.voiceLaneDeps);
      }

      if (msg.type === "text_turn") {
        const text = String(msg.text ?? "").trim();
        if (!text) return;
        const turnNoTts = typeof msg.noTts === "boolean" ? msg.noTts : sessionNoTts;
        await runTurnFromText(text, msg.voice || voiceName, turnNoTts);
        return;
      }

      if (msg.type === "utterance_end") {
        const buffered = audioBuffers.length > 0 ? Buffer.concat(audioBuffers) : Buffer.alloc(0);
        audioBuffers = [];
        const audio = msg.audio ? Buffer.from(msg.audio, "base64") : buffered;
        if (audio.length === 0) {
          sendJson({ type: "transcript", turnId: turnCounter, text: "" });
          return;
        }
        const provider = opts.speechProvider ?? getSpeechProvider();
        try {
          const text = await provider.transcribe(audio, { mime: msg.mime ?? "audio/webm" });
          sendJson({ type: "transcript", turnId: turnCounter + 1, text });
          if (text.trim()) {
            await runTurnFromText(text.trim(), msg.voice || voiceName);
          }
        } catch (err) {
          sendJson({ type: "error", message: (err as Error).message || "Transcription failed" });
        }
      }
    });

    ws.on("close", () => {
      cancelActiveTurn();
      if (session) session.connected = false;
    });
  });

  return wss;
}
