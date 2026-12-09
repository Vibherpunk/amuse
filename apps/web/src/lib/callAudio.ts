let ctx: AudioContext | null = null;

export function callAudio(): AudioContext {
  const AC = (window as any).AudioContext || (window as any).webkitAudioContext;
  ctx ??= new AC() as AudioContext;
  return ctx;
}

/**
 * Must run synchronously inside the tap that starts a call. Browsers (Safari especially, and
 * Chrome inside embedded previews) only let a page make sound from an audio context that was
 * started by a user gesture; the reply arrives seconds later, long after the gesture.
 */
export function unlockCallAudio() {
  const c = callAudio();
  void c.resume();
  const s = c.createBufferSource();
  s.buffer = c.createBuffer(1, 1, 22050);
  s.connect(c.destination);
  s.start(0);
}

/** Short tones so the person knows when the call is listening and when it heard them. */
export function chime(kind: "listen" | "heard" | "end") {
  const c = callAudio();
  if (c.state !== "running") return;
  const notes = kind === "listen" ? [660, 880] : kind === "heard" ? [880, 660] : [520, 390];
  notes.forEach((f, i) => {
    const o = c.createOscillator();
    const g = c.createGain();
    const t = c.currentTime + i * 0.09;
    o.frequency.value = f;
    o.type = "sine";
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.12, t + 0.015);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.16);
    o.connect(g).connect(c.destination);
    o.start(t);
    o.stop(t + 0.18);
  });
}

/** Split a reply so the first sentence can be voiced (and heard) while the rest is still being generated. */
export function splitForSpeech(text: string): string[] {
  const sentences = (
    text
      .replace(/\s+/g, " ")
      .trim()
      .match(/[^.!?…]+[.!?…]*["')\]]*\s*/g) ?? [text]
  )
    .map((s) => s.trim())
    .filter(Boolean);
  const out: string[] = [];
  let buf = "";
  for (const s of sentences) {
    const limit = out.length === 0 ? 0 : 180;
    if (buf && (buf + " " + s).length > limit) {
      out.push(buf);
      buf = s;
    } else buf = buf ? buf + " " + s : s;
  }
  if (buf) out.push(buf);
  return out;
}

export type VoiceStats = {
  ctxState: string;
  chunksPlayed: number;
  secondsPlayed: number;
  peakOut: number;
  firstAudioMs: number | null;
  blocked: boolean;
  engine?: string;
};

export function voiceStats(): VoiceStats {
  return ((window as any).__amuseVoiceStats ??= { ctxState: "", chunksPlayed: 0, secondsPlayed: 0, peakOut: 0, firstAudioMs: null, blocked: false });
}

/**
 * Speak text through the call's audio context, one chunk at a time: chunk n+1 is generated on the
 * server while chunk n plays. Resolves when done or when `stop.stopped` is set.
 */
export async function speakChunks(
  text: string,
  fetchChunk: (t: string) => Promise<ArrayBuffer>,
  opts: { stop: { stopped: boolean; current?: AudioBufferSourceNode }; onStart: () => void; onLevel: (l: number) => void },
) {
  const c = callAudio();
  await c.resume().catch(() => undefined);
  const stats = voiceStats();
  stats.ctxState = c.state;
  if (c.state !== "running") {
    stats.blocked = true;
    throw new Error("audio blocked");
  }
  const an = c.createAnalyser();
  an.fftSize = 512;
  an.connect(c.destination);
  const data = new Uint8Array(an.fftSize);
  const meter = setInterval(() => {
    an.getByteTimeDomainData(data);
    let max = 0;
    for (const v of data) max = Math.max(max, Math.abs(v - 128));
    stats.peakOut = Math.max(stats.peakOut, max);
    opts.onLevel(max / 128);
  }, 60);
  const t0 = performance.now();
  const decode = (t: string) => fetchChunk(t).then((b) => c.decodeAudioData(b));
  try {
    const chunks = splitForSpeech(text);
    let next: Promise<AudioBuffer> | null = chunks.length ? decode(chunks[0]!) : null;
    for (let i = 0; i < chunks.length && next; i++) {
      const buf = await next;
      next = i + 1 < chunks.length ? decode(chunks[i + 1]!) : null;
      next?.catch(() => undefined);
      if (opts.stop.stopped) return;
      if (stats.firstAudioMs == null) stats.firstAudioMs = Math.round(performance.now() - t0);
      if (i === 0) opts.onStart();
      const startedAt = c.currentTime;
      await new Promise<void>((resolve) => {
        const s = c.createBufferSource();
        s.buffer = buf;
        s.connect(an);
        s.onended = () => resolve();
        opts.stop.current = s;
        s.start();
      });
      opts.stop.current = undefined;
      stats.chunksPlayed++;
      stats.secondsPlayed += Math.min(buf.duration, c.currentTime - startedAt);
      if (opts.stop.stopped) return;
    }
  } finally {
    clearInterval(meter);
    opts.onLevel(0);
    an.disconnect();
  }
}

export interface DuplexAudioEngine {
  /** Feed 24 kHz int16 LE mono PCM bytes into the AudioWorklet ring buffer (resampled to AudioContext rate). */
  pushPcm16(pcmBytes: ArrayBuffer, srcSampleRate?: number): void;
  /** Flush queued playback immediately on barge-in. */
  clearPlayback(): void;
  /** Adjust output GainNode level smoothly (0..1.5). */
  setGain(gain: number): void;
  /** Attach a MediaStream for AudioWorklet mic RMS + VAD monitoring. */
  attachMic(stream: MediaStream, onMicFrame: (rms: number) => void): Promise<() => void>;
  /** Dispose nodes and listeners. */
  dispose(): void;
}

const PLAYBACK_WORKLET_CODE = `
class AmusePlaybackProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.cap = 24000 * 30;
    this.ring = new Float32Array(this.cap);
    this.r = 0;
    this.w = 0;
    this.count = 0;
    this.tick = 0;
    this.port.onmessage = (e) => {
      const msg = e.data;
      if (msg && msg.type === 'clear') {
        this.r = 0; this.w = 0; this.count = 0;
        this.port.postMessage({ type: 'playback_rms', rms: 0, queued: 0 });
        return;
      }
      if (msg && msg.samples instanceof Float32Array) {
        const s = msg.samples;
        for (let i = 0; i < s.length; i++) {
          if (this.count >= this.cap) {
            this.r = (this.r + 1) % this.cap;
            this.count--;
          }
          this.ring[this.w] = s[i];
          this.w = (this.w + 1) % this.cap;
          this.count++;
        }
      }
    };
  }
  process(_inputs, outputs) {
    const out = outputs[0]?.[0];
    if (!out) return true;
    let sumSq = 0;
    for (let i = 0; i < out.length; i++) {
      let v = 0;
      if (this.count > 0) {
        v = this.ring[this.r];
        this.r = (this.r + 1) % this.cap;
        this.count--;
      }
      out[i] = v;
      sumSq += v * v;
    }
    this.tick++;
    if (this.tick % 3 === 0) {
      const rms = Math.sqrt(sumSq / out.length);
      this.port.postMessage({ type: 'playback_rms', rms, queued: this.count });
    }
    return true;
  }
}
registerProcessor('amuse-playback-processor', AmusePlaybackProcessor);
`;

const CAPTURE_WORKLET_CODE = `
class AmuseCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.tick = 0;
  }
  process(inputs) {
    const ch = inputs[0]?.[0];
    if (!ch || ch.length === 0) return true;
    let sumSq = 0;
    for (let i = 0; i < ch.length; i++) sumSq += ch[i] * ch[i];
    this.tick++;
    if (this.tick % 3 === 0) {
      const rms = Math.sqrt(sumSq / ch.length);
      this.port.postMessage({ type: 'mic_rms', rms });
    }
    return true;
  }
}
registerProcessor('amuse-capture-processor', AmuseCaptureProcessor);
`;

/** Linearly resample Float32 mono audio from srcRate to dstRate. */
export function resampleLinear(input: Float32Array, srcRate: number, dstRate: number): Float32Array {
  if (srcRate === dstRate || input.length === 0) return input;
  const ratio = srcRate / dstRate;
  const outLen = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(input.length - 1, i0 + 1);
    const frac = pos - i0;
    out[i] = input[i0]! * (1 - frac) + input[i1]! * frac;
  }
  return out;
}

const registeredWorklets = new WeakSet<AudioContext>();

async function ensureWorklets(c: AudioContext) {
  if (registeredWorklets.has(c) || !c.audioWorklet) return;
  const playUrl = URL.createObjectURL(new Blob([PLAYBACK_WORKLET_CODE], { type: "application/javascript" }));
  const capUrl = URL.createObjectURL(new Blob([CAPTURE_WORKLET_CODE], { type: "application/javascript" }));
  try {
    await c.audioWorklet.addModule(playUrl);
    await c.audioWorklet.addModule(capUrl);
    registeredWorklets.add(c);
  } finally {
    URL.revokeObjectURL(playUrl);
    URL.revokeObjectURL(capUrl);
  }
}

/**
 * Create an AudioWorklet-backed full-duplex audio engine with GainNode output
 * and playback-locked RMS metering.
 */
export async function createDuplexAudioEngine(opts: { onPlaybackRms: (rms: number, queuedSamples: number) => void }): Promise<DuplexAudioEngine> {
  const c = callAudio();
  await c.resume().catch(() => undefined);
  const stats = voiceStats();
  stats.ctxState = c.state;
  stats.blocked = c.state !== "running";
  stats.engine = "duplex-worklet";
  const t0 = performance.now();
  const gainNode = c.createGain();
  gainNode.gain.value = 1;
  gainNode.connect(c.destination);

  let playNode: AudioWorkletNode | null = null;
  let useWorklet = false;
  try {
    await ensureWorklets(c);
    if (registeredWorklets.has(c)) {
      playNode = new AudioWorkletNode(c, "amuse-playback-processor");
      playNode.port.onmessage = (e) => {
        if (e.data?.type === "playback_rms") {
          opts.onPlaybackRms(Math.min(1, e.data.rms * 4), e.data.queued ?? 0);
        }
      };
      playNode.connect(gainNode);
      useWorklet = true;
    }
  } catch {
    useWorklet = false;
  }

  let nextPlayTime = c.currentTime;
  const activeFallbackSources = new Set<AudioBufferSourceNode>();

  const clearPlayback = () => {
    if (useWorklet && playNode) {
      playNode.port.postMessage({ type: "clear" });
    }
    for (const s of activeFallbackSources) {
      try {
        s.stop();
      } catch {}
    }
    activeFallbackSources.clear();
    nextPlayTime = c.currentTime;
    opts.onPlaybackRms(0, 0);
  };

  return {
    pushPcm16(pcmBytes: ArrayBuffer, srcSampleRate = 24000) {
      const view = new Int16Array(pcmBytes, 0, Math.floor(pcmBytes.byteLength / 2));
      if (view.length === 0) return;
      stats.chunksPlayed += 1;
      stats.secondsPlayed += view.length / srcSampleRate;
      if (stats.firstAudioMs == null) stats.firstAudioMs = Math.round(performance.now() - t0);
      const f32 = new Float32Array(view.length);
      for (let i = 0; i < view.length; i++) f32[i] = view[i]! / 32768;

      if (useWorklet && playNode) {
        const resampled = resampleLinear(f32, srcSampleRate, c.sampleRate);
        playNode.port.postMessage({ samples: resampled }, [resampled.buffer]);
        return;
      }

      const buf = c.createBuffer(1, f32.length, srcSampleRate);
      buf.copyToChannel(f32, 0);
      const src = c.createBufferSource();
      src.buffer = buf;
      src.connect(gainNode);
      const startAt = Math.max(c.currentTime, nextPlayTime);
      nextPlayTime = startAt + buf.duration;
      activeFallbackSources.add(src);
      let sumSq = 0;
      for (let i = 0; i < f32.length; i++) sumSq += f32[i]! * f32[i]!;
      opts.onPlaybackRms(Math.min(1, Math.sqrt(sumSq / f32.length) * 4), f32.length);
      src.onended = () => {
        activeFallbackSources.delete(src);
        if (activeFallbackSources.size === 0) opts.onPlaybackRms(0, 0);
      };
      src.start(startAt);
    },
    clearPlayback,
    setGain(gain: number) {
      const clamped = Math.max(0, Math.min(1.5, gain));
      gainNode.gain.setTargetAtTime(clamped, c.currentTime, 0.015);
    },
    async attachMic(stream: MediaStream, onMicFrame: (rms: number) => void) {
      const src = c.createMediaStreamSource(stream);
      if (useWorklet) {
        const capNode = new AudioWorkletNode(c, "amuse-capture-processor");
        capNode.port.onmessage = (e) => {
          if (e.data?.type === "mic_rms") onMicFrame(Math.min(1, e.data.rms * 4));
        };
        const sink = c.createGain();
        sink.gain.value = 0;
        src.connect(capNode);
        capNode.connect(sink);
        sink.connect(c.destination);
        return () => {
          try {
            src.disconnect();
            capNode.disconnect();
            sink.disconnect();
          } catch {}
        };
      }
      const an = c.createAnalyser();
      an.fftSize = 512;
      src.connect(an);
      const data = new Uint8Array(an.fftSize);
      const iv = setInterval(() => {
        an.getByteTimeDomainData(data);
        let sumSq = 0;
        for (const v of data) {
          const n = (v - 128) / 128;
          sumSq += n * n;
        }
        onMicFrame(Math.min(1, Math.sqrt(sumSq / data.length) * 4));
      }, 60);
      return () => {
        clearInterval(iv);
        try {
          src.disconnect();
          an.disconnect();
        } catch {}
      };
    },
    dispose() {
      clearPlayback();
      try {
        playNode?.disconnect();
        gainNode.disconnect();
      } catch {}
    },
  };
}
