import { useEffect, useRef, useState } from "react";
import { ExternalLink, Mic, MicOff, PhoneOff, Hand } from "lucide-react";
import { post } from "../lib/api";
import { AgentAvatar } from "./Creature";
import { recordToBase64 } from "./Composer";
import { capabilities, deviceSpeechSupported, recognizeOnce, speakOnDevice, speakSentences, voiceEngine } from "../lib/speech";
import { callAudio, chime, createDuplexAudioEngine, voiceStats, type DuplexAudioEngine } from "../lib/callAudio";
import { connectWebRtcBridge, type WebRtcBridgeConnection } from "../lib/voiceBridge";

type Phase = "connecting" | "listening" | "transcribing" | "thinking" | "preparing" | "speaking" | "muted" | "error";

const LABEL: Record<Phase, string> = {
  connecting: "Connecting…",
  listening: "Listening",
  transcribing: "Got it…",
  thinking: "Thinking",
  preparing: "About to speak…",
  speaking: "Speaking",
  muted: "Muted",
  error: "Something's wrong",
};

const cleanForSpeech = (s: string) =>
  s
    .replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "")
    .replace(/^>>.*$/gm, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[#*_`>|]/g, "")
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/\s+/g, " ")
    .trim();

const inFrame = (() => {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
})();

/** Hands-free full-duplex voice call over /api/voice/ws with continuous open-mic VAD barge-in, AudioWorklet RMS metering, GainNode, and wake lock. */
export function VoiceMode({
  open,
  onClose,
  chatId,
  avatarUrl,
  name,
  voice,
}: {
  open: boolean;
  onClose: () => void;
  chatId: number;
  avatarUrl?: string | null;
  name: string;
  voice: string;
}) {
  const [phase, setPhase] = useState<Phase>("connecting");
  const [you, setYou] = useState("");
  const [reply, setReply] = useState("");
  const [hint, setHint] = useState("");
  const [level, setLevel] = useState(0);
  const [muted, setMuted] = useState(false);
  const [frameFix, setFrameFix] = useState(false);
  const [status, setStatus] = useState("");

  const active = useRef(false);
  const mutedRef = useRef(false);
  const phaseRef = useRef<Phase>("connecting");
  const engineRef = useRef(voiceEngine());
  const wsRef = useRef<WebSocket | null>(null);
  const bridgeRef = useRef<WebRtcBridgeConnection | null>(null);
  const audioEngineRef = useRef<DuplexAudioEngine | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const detachMicRef = useRef<(() => void) | null>(null);
  const stopper = useRef<{ stop?: () => void }>({});
  const playbackStop = useRef<{ stopped: boolean }>({ stopped: false });
  const wakeLockRef = useRef<WakeLockSentinel | null>(null);
  const emptyStreak = useRef(0);
  const sampleRateRef = useRef(24000);
  const ttsStreamDoneRef = useRef(true);
  const vadThresholdRef = useRef(0.14);
  const bargeInFramesRef = useRef(0);
  const bargeInPendingRef = useRef(false);
  const vadStateRef = useRef<{ spoke: boolean; lastLoud: number; startedAt: number }>({
    spoke: false,
    lastLoud: 0,
    startedAt: 0,
  });

  const go = (p: Phase) => ((phaseRef.current = p), setPhase(p));

  const fail = (msg: string, fixInTab = false) => {
    active.current = false;
    go("error");
    setHint(msg);
    setFrameFix(fixInTab && inFrame);
  };

  const closeMic = () => {
    stopper.current.stop?.();
    detachMicRef.current?.();
    detachMicRef.current = null;
    micStreamRef.current?.getTracks().forEach((t) => t.stop());
    micStreamRef.current = null;
  };

  const triggerBargeIn = () => {
    audioEngineRef.current?.clearPlayback();
    playbackStop.current.stopped = true;
    ttsStreamDoneRef.current = true;
    if ("speechSynthesis" in window) speechSynthesis.cancel();
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      bargeInPendingRef.current = true;
      wsRef.current.send(JSON.stringify({ type: "barge_in" }));
    }
    setLevel(0);
    if (!mutedRef.current && active.current && phaseRef.current !== "listening") {
      go("listening");
      setHint("Go ahead, I'm listening.");
      void listenLoop();
    }
  };

  const ensureOpenMic = async (): Promise<MediaStream | null> => {
    if (micStreamRef.current && micStreamRef.current.getTracks().some((t) => t.readyState === "live")) {
      return micStreamRef.current;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (e: any) {
      if (e?.name === "NotFoundError") fail("No microphone found. Plug one in and try again.");
      else
        fail(
          inFrame
            ? "This preview window isn't allowed to use your microphone. Open Amuse in its own tab to call."
            : "Amuse can't use your microphone. Allow microphone access for this site, then try again.",
          true,
        );
      return null;
    }
    if (!active.current || mutedRef.current) {
      stream.getTracks().forEach((t) => t.stop());
      return null;
    }
    micStreamRef.current = stream;
    if (audioEngineRef.current && !detachMicRef.current) {
      detachMicRef.current = await audioEngineRef.current.attachMic(stream, (rms) => {
        if (!active.current || mutedRef.current) return;
        const curPhase = phaseRef.current;
        const threshold = vadThresholdRef.current;
        if (curPhase === "listening") {
          setLevel(rms);
          if (rms > threshold) {
            vadStateRef.current.lastLoud = Date.now();
            if (!vadStateRef.current.spoke) setHint("I'm hearing you…");
            vadStateRef.current.spoke = true;
          }
          if (vadStateRef.current.spoke && Date.now() - vadStateRef.current.lastLoud > 750) stopper.current.stop?.();
          if (!vadStateRef.current.spoke && Date.now() - vadStateRef.current.startedAt > 15000) stopper.current.stop?.();
        } else if (curPhase === "speaking" || curPhase === "preparing") {
          // Open-mic VAD barge-in: 3 consecutive active frames (~150 ms) cancel TTS and active Tier 1 turn.
          if (rms > threshold) {
            bargeInFramesRef.current += 1;
            if (bargeInFramesRef.current >= 3) {
              bargeInFramesRef.current = 0;
              triggerBargeIn();
            }
          } else {
            bargeInFramesRef.current = 0;
          }
        }
      });
    }
    return stream;
  };

  const retry = (startedAt: number, why = "I didn't catch that. Go ahead…") => {
    if (!active.current) return;
    emptyStreak.current = Date.now() - startedAt < 800 ? emptyStreak.current + 1 : 0;
    if (emptyStreak.current >= 3) return fail("I can't hear anything. Check that your microphone is allowed and working, then try again.", true);
    setHint(why);
    setTimeout(() => void listenLoop(), emptyStreak.current ? 600 : 0);
  };

  const listenLoop = async () => {
    if (!active.current) return;
    if (mutedRef.current) return go("muted");
    if (phaseRef.current === "speaking" || phaseRef.current === "preparing") return;
    go("listening");
    chime("listen");
    const startedAt = Date.now();
    const caps = await capabilities();
    if (typeof caps.vadThreshold === "number") vadThresholdRef.current = caps.vadThreshold;

    if (engineRef.current === "device" || !caps.serverSpeech) {
      if (!deviceSpeechSupported()) return fail("Voice calls need Chrome, Edge or Safari here.");
      setYou("");
      let err = "";
      const text = await recognizeOnce({ onInterim: (t) => t && (setYou(t), setHint("")), stop: stopper.current, onError: (e) => (err = e) });
      setLevel(0);
      if (!active.current || mutedRef.current) return mutedRef.current ? go("muted") : undefined;
      if (err === "not-allowed" || err === "service-not-allowed")
        return fail("Amuse can't use your microphone. Allow microphone access for this site, then try again.", true);
      if (!text) return retry(startedAt, "I didn't catch that. Talk whenever you're ready.");
      chime("heard");
      setYou(text);
      setReply("");
      go("thinking");
      const res = await post(`/chats/${chatId}/messages`, { content: text, voice: true });
      if (res.started === false && !res.steered) {
        const msg = "I've hit today's usage limit, so I'll pause here.";
        setReply(msg);
        await speakOnDevice(msg);
      }
      return;
    }

    const stream = await ensureOpenMic();
    if (!stream || !active.current || mutedRef.current) {
      if (mutedRef.current) go("muted");
      return;
    }

    setHint("Go ahead, I'm listening.");
    vadStateRef.current = { spoke: false, lastLoud: Date.now(), startedAt: Date.now() };
    bargeInFramesRef.current = 0;

    // Record the utterance from the continuously open MediaStream without closing the stream afterward.
    const r = await recordToBase64(stream, 30000, stopper.current);
    setLevel(0);

    if (!active.current || mutedRef.current) return mutedRef.current ? go("muted") : undefined;
    if (!vadStateRef.current.spoke) return retry(Date.now(), "I didn't hear anything. Talk whenever you're ready.");

    chime("heard");
    go("transcribing");
    setHint("");

    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "utterance_end", audio: r.audio, mime: r.mime, voice }));
    } else {
      try {
        const { text } = await post("/voice/transcribe", { audio: r.audio, mime: r.mime });
        if (!active.current || mutedRef.current) return;
        if (!text?.trim()) return retry(Date.now());
        setYou(text);
        setReply("");
        go("thinking");
        await post(`/chats/${chatId}/messages`, { content: text, voice: true });
      } catch {
        if (active.current) fail("Transcription failed. Check that your speech service is running.");
      }
    }
  };

  const interrupt = () => {
    triggerBargeIn();
  };

  const toggleMute = () => {
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    if (next) {
      if (bridgeRef.current) {
        micStreamRef.current?.getAudioTracks().forEach((t) => {
          t.enabled = false;
        });
        go("muted");
        return;
      }
      closeMic();
      triggerBargeIn();
      go("muted");
    } else if (active.current) {
      if (bridgeRef.current) {
        micStreamRef.current?.getAudioTracks().forEach((t) => {
          t.enabled = true;
        });
        go("listening");
        return;
      }
      void listenLoop();
    }
  };

  useEffect(() => {
    if (!open) return;
    active.current = true;
    mutedRef.current = false;
    bargeInPendingRef.current = false;
    setMuted(false);
    setYou("");
    setReply("");
    setHint("");
    setFrameFix(false);
    setStatus("");
    engineRef.current = voiceEngine();
    go("connecting");

    const acquireWakeLock = async () => {
      try {
        if ("wakeLock" in navigator && !wakeLockRef.current) {
          wakeLockRef.current = await navigator.wakeLock.request("screen");
        }
      } catch {
        // Wake lock is best-effort and unsupported in some contexts.
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible" && active.current) void acquireWakeLock();
    };
    void acquireWakeLock();
    document.addEventListener("visibilitychange", onVisibility);

    let disposed = false;
    const bridgeAbort = new AbortController();
    void (async () => {
      const caps = await capabilities();
      if (typeof caps.vadThreshold === "number") vadThresholdRef.current = caps.vadThreshold;
      if (disposed) return;

      if (caps.voiceBridgeUrl && engineRef.current !== "device") {
        try {
          const stream = await ensureOpenMic();
          if (stream && !disposed && active.current) {
            const conn = await connectWebRtcBridge(caps.voiceBridgeUrl, stream, {
              chatId,
              voice,
              signal: bridgeAbort.signal,
            });
            if (disposed || !active.current) {
              conn.close();
              return;
            }
            bridgeRef.current = conn;
            go("listening");
            setHint("Connected to external voice bridge.");
            return;
          }
        } catch {
          // External WebRTC bridge unavailable; fall back to Amuse's built-in full-duplex WebSocket lane.
        }
      }

      const eng = await createDuplexAudioEngine({
        onPlaybackRms: (rms, queuedSamples) => {
          if (disposed) return;
          if (phaseRef.current === "speaking") {
            setLevel(rms);
            voiceStats().peakOut = Math.max(voiceStats().peakOut, Math.round(rms * 128));
          }
          if (ttsStreamDoneRef.current && queuedSamples === 0 && phaseRef.current === "speaking" && active.current && !mutedRef.current) {
            setLevel(0);
            void listenLoop();
          }
        },
      });
      if (disposed) {
        eng.dispose();
        return;
      }
      audioEngineRef.current = eng;

      if (caps.serverSpeech && caps.duplexVoice !== false && engineRef.current !== "device") {
        const proto = location.protocol === "https:" ? "wss:" : "ws:";
        const ws = new WebSocket(`${proto}//${location.host}/api/voice/ws`);
        ws.binaryType = "arraybuffer";
        wsRef.current = ws;

        ws.onopen = () => {
          if (!active.current) return ws.close();
          ws.send(JSON.stringify({ type: "start", chatId, voice }));
        };

        ws.onmessage = async (ev) => {
          if (!active.current) return;
          if (ev.data instanceof ArrayBuffer) {
            if (bargeInPendingRef.current) return;
            if (phaseRef.current !== "speaking") go("speaking");
            ttsStreamDoneRef.current = false;
            audioEngineRef.current?.pushPcm16(ev.data, sampleRateRef.current);
            return;
          }
          let msg: any;
          try {
            msg = JSON.parse(String(ev.data));
          } catch {
            return;
          }
          if (msg.type === "barge_in_ack") {
            bargeInPendingRef.current = false;
            return;
          }
          if (msg.type === "ready") {
            sampleRateRef.current = Number(msg.sampleRate) || 24000;
            if (Array.isArray(msg.heldResults) && msg.heldResults.length > 0) {
              const latest = msg.heldResults[msg.heldResults.length - 1];
              const clean = cleanForSpeech(latest.summary ?? "");
              setReply(clean);
              if (clean) ((window as any).__amuseSpoken ??= []).push(clean);
            }
            void listenLoop();
          } else if (msg.type === "transcript") {
            if (!msg.text?.trim()) {
              retry(Date.now());
            } else {
              setYou(msg.text);
              setReply("");
              go("thinking");
            }
          } else if (msg.type === "text_delta") {
            if (!bargeInPendingRef.current) setReply((prev) => cleanForSpeech(prev + (msg.delta ?? "")));
          } else if (msg.type === "tts_start") {
            if (bargeInPendingRef.current) return;
            sampleRateRef.current = Number(msg.sampleRate) || 24000;
            ttsStreamDoneRef.current = false;
            go("preparing");
          } else if (msg.type === "tts_end") {
            if (bargeInPendingRef.current) return;
            ttsStreamDoneRef.current = true;
          } else if (msg.type === "turn_done") {
            if (bargeInPendingRef.current) return;
            if (msg.text) {
              const clean = cleanForSpeech(msg.text);
              setReply(clean);
              if (clean) ((window as any).__amuseSpoken ??= []).push(clean);
            }
            if (ttsStreamDoneRef.current && phaseRef.current !== "speaking" && !mutedRef.current) {
              void listenLoop();
            }
          } else if (msg.type === "background_result") {
            const clean = cleanForSpeech(msg.summary ?? "");
            setReply(clean);
            if (clean) ((window as any).__amuseSpoken ??= []).push(clean);
            if (engineRef.current === "device") {
              await speakSentences(clean, {
                stop: playbackStop.current,
                onStart: () => active.current && go("speaking"),
                onLevel: setLevel,
              });
            }
          } else if (msg.type === "error") {
            setHint(msg.message ?? "Voice error");
            if (!mutedRef.current && active.current) void listenLoop();
          }
        };

        ws.onerror = () => {
          bargeInPendingRef.current = false;
          if (active.current && phaseRef.current === "connecting") {
            fail("Could not connect to the voice WebSocket.");
          }
        };

        ws.onclose = () => {
          bargeInPendingRef.current = false;
        };
      } else {
        void listenLoop();
      }
    })();

    return () => {
      disposed = true;
      bridgeAbort.abort();
      active.current = false;
      bargeInPendingRef.current = false;
      document.removeEventListener("visibilitychange", onVisibility);
      void wakeLockRef.current?.release().catch(() => undefined);
      wakeLockRef.current = null;
      bridgeRef.current?.close();
      bridgeRef.current = null;
      closeMic();
      playbackStop.current.stopped = true;
      wsRef.current?.close();
      wsRef.current = null;
      audioEngineRef.current?.dispose();
      audioEngineRef.current = null;
      if ("speechSynthesis" in window) speechSynthesis.cancel();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!open) return null;
  const ringScale = 1 + (phase === "listening" || phase === "speaking" ? level * 0.35 : 0);
  const ringColor = phase === "speaking" || phase === "preparing" ? "#3b82f6" : phase === "error" ? "#ef4444" : phase === "muted" ? "#9ca3af" : "#22c55e";
  const statusLine = /^is /i.test(status) ? `${name} ${status}…` : status;
  const sub = phase === "muted" ? "Your mic is off. Tap the mic to talk." : phase === "thinking" && status ? statusLine : hint;

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col items-center justify-between bg-[var(--bg)] py-10"
      data-testid="voice-overlay"
      data-phase={phase}
      onClick={() => void callAudio().resume()}
    >
      <div className="text-sm text-[var(--muted)]">Call with {name}</div>

      <div className="flex flex-col items-center gap-6">
        <div className="relative flex h-[260px] w-[260px] items-center justify-center">
          <div
            className={`absolute inset-6 rounded-full transition-transform duration-75 ${phase === "thinking" || phase === "transcribing" || phase === "preparing" || phase === "connecting" ? "animate-pulse" : ""}`}
            style={{
              transform: `scale(${ringScale})`,
              boxShadow: `0 0 0 6px ${ringColor}55, 0 0 40px 6px ${ringColor}33`,
              opacity: phase === "muted" ? 0.25 : 1,
            }}
            data-testid="voice-ring"
          />
          <AgentAvatar avatarUrl={avatarUrl} size={180} busy={phase === "thinking" || phase === "transcribing"} />
        </div>
        <div className="flex items-center gap-2 text-sm font-medium uppercase tracking-widest text-[var(--muted)]" data-testid="voice-phase">
          {(phase === "listening" || phase === "speaking") && (
            <span className="flex h-4 items-end gap-[3px]">
              {[0.6, 1, 0.75].map((k, i) => (
                <span key={i} className="w-[3px] rounded-full" style={{ height: `${4 + Math.round(level * 12 * k)}px`, background: ringColor }} />
              ))}
            </span>
          )}
          {LABEL[phase]}
        </div>
        <div className="flex min-h-[110px] max-w-lg flex-col items-center gap-3 px-6 text-center">
          {you && phase !== "speaking" && phase !== "preparing" && (
            <div className="text-base text-[var(--muted)]" data-testid="voice-you">
              You: “{you}”
            </div>
          )}
          {reply && (phase === "speaking" || phase === "preparing") && (
            <div className="text-lg leading-relaxed" data-testid="voice-caption">
              {reply}
            </div>
          )}
          {sub && (
            <div className={`text-sm ${phase === "error" ? "text-red-400" : "text-[var(--muted)]"}`} data-testid="voice-hint">
              {sub}
            </div>
          )}
          {frameFix && (
            <button
              onClick={() => window.open(location.href, "_blank")}
              className="flex items-center gap-2 rounded-full bg-[var(--card)] px-4 py-2 text-sm hover:bg-[var(--hover)]"
            >
              <ExternalLink size={15} /> Open Amuse in a new tab
            </button>
          )}
          {phase === "error" && (
            <button
              onClick={() => {
                active.current = true;
                emptyStreak.current = 0;
                setFrameFix(false);
                void callAudio().resume();
                void listenLoop();
              }}
              className="rounded-full bg-[var(--card)] px-4 py-2 text-sm hover:bg-[var(--hover)]"
            >
              Try again
            </button>
          )}
        </div>
      </div>

      <div className="flex items-center gap-6">
        <button
          onClick={toggleMute}
          className={`flex h-14 w-14 items-center justify-center rounded-full ${muted ? "bg-white text-black" : "bg-[var(--card)] hover:bg-[var(--hover)]"}`}
          aria-label={muted ? "Unmute" : "Mute"}
          data-testid="voice-mute"
        >
          {muted ? <MicOff size={22} /> : <Mic size={22} />}
        </button>
        {(phase === "speaking" || phase === "preparing") && (
          <button
            onClick={interrupt}
            className="flex h-14 items-center gap-2 rounded-full bg-[var(--card)] px-5 text-sm hover:bg-[var(--hover)]"
            aria-label="Interrupt"
            data-testid="voice-interrupt"
          >
            <Hand size={18} /> Interrupt
          </button>
        )}
        <button
          onClick={onClose}
          className="flex h-14 w-14 items-center justify-center rounded-full bg-red-500 text-white hover:bg-red-600"
          aria-label="End voice mode"
          data-testid="voice-end"
        >
          <PhoneOff size={22} />
        </button>
      </div>
    </div>
  );
}
