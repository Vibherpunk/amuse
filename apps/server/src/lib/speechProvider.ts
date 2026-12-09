import {
  MODELS,
  audioBaseUrl,
  openaiBaseUrl,
  speechApiKey,
  speechBaseUrl,
  speechProtocol,
  speechSampleRate,
  speechSilenceTrim,
  transcribeApiKey,
  transcribeBaseUrl,
  type SpeechProtocol,
} from "./config";
import { mapSpeechVoice, speechOpenai, transcribeOpenai } from "./ai";

export interface TranscribeOptions {
  mime?: string;
  filename?: string;
  signal?: AbortSignal;
}

export interface SynthOptions {
  voice?: string;
  signal?: AbortSignal;
  sampleRate?: number;
  trimSilence?: boolean;
}

export interface SpeechProvider {
  readonly protocol: SpeechProtocol;
  transcribe(audio: Buffer, opts?: TranscribeOptions): Promise<string>;
  synthesizeWav(text: string, opts?: SynthOptions): Promise<Buffer>;
  synthesizePcmStream(text: string, opts?: SynthOptions): AsyncIterable<Buffer>;
  warm(): Promise<void>;
}

/** Trim leading and trailing low-amplitude int16 LE mono PCM samples while keeping a small attack/release pad. */
export function trimSilencePcm16(pcm: Buffer, threshold = 180, padSamples = 240): Buffer {
  const alignedLen = pcm.length - (pcm.length % 2);
  if (alignedLen < 2) return Buffer.alloc(0);
  const sampleCount = alignedLen / 2;
  let firstActive = -1;
  let lastActive = -1;
  for (let i = 0; i < sampleCount; i++) {
    const sample = Math.abs(pcm.readInt16LE(i * 2));
    if (sample >= threshold) {
      if (firstActive === -1) firstActive = i;
      lastActive = i;
    }
  }
  if (firstActive === -1) return Buffer.alloc(0);
  const start = Math.max(0, firstActive - padSamples);
  const end = Math.min(sampleCount, lastActive + padSamples + 1);
  return Buffer.from(pcm.subarray(start * 2, end * 2));
}

/** Wrap raw 16-bit signed LE PCM in a 44-byte RIFF/WAVE header. */
export function pcm16ToWav(pcm: Buffer, sampleRate = 24000, channels = 1): Buffer {
  const aligned = pcm.length - (pcm.length % 2);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + aligned, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(aligned, 40);
  return Buffer.concat([header, pcm.subarray(0, aligned)]);
}

/** Extract raw PCM data from a RIFF/WAVE buffer (or return input if no RIFF header is present). */
export function wavToPcm16(wav: Buffer): { pcm: Buffer; sampleRate: number } {
  if (wav.length < 44 || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") {
    return { pcm: wav.subarray(0, wav.length - (wav.length % 2)), sampleRate: speechSampleRate };
  }
  let sampleRate = speechSampleRate;
  let offset = 12;
  while (offset + 8 <= wav.length) {
    const id = wav.toString("ascii", offset, offset + 4);
    const size = wav.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (id === "fmt " && bodyStart + 8 <= wav.length) {
      sampleRate = wav.readUInt32LE(bodyStart + 4) || speechSampleRate;
    } else if (id === "data") {
      const end = Math.min(wav.length, bodyStart + size);
      const len = end - bodyStart;
      return { pcm: wav.subarray(bodyStart, bodyStart + len - (len % 2)), sampleRate };
    }
    offset = bodyStart + size + (size % 2);
  }
  return { pcm: wav.subarray(44, wav.length - ((wav.length - 44) % 2)), sampleRate };
}

/** A 1-second silent 16 kHz mono WAV used to pre-load Whisper models. */
export function silentWav(): Buffer<ArrayBuffer> {
  const samples = 16000;
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(samples * 2, 40);
  return buf;
}

function extForMime(mime: string) {
  if (mime.includes("mp4")) return "mp4";
  if (mime.includes("ogg")) return "ogg";
  if (mime.includes("wav")) return "wav";
  return "webm";
}

function stripBaseV1(url: string | undefined): string | undefined {
  if (!url) return undefined;
  return url.replace(/\/+$/, "").replace(/\/v1$/i, "");
}

export interface MlxProviderConfig {
  transcribeUrl: string;
  synthUrl: string;
  transcribeApiKey?: string;
  speechApiKey?: string;
  transcribeModel?: string;
  speechModel?: string;
  sampleRate?: number;
  trimSilence?: boolean;
  fetchImpl?: typeof fetch;
}

export function createVibherpunkMlxProvider(cfg: MlxProviderConfig): SpeechProvider {
  const fetchFn = cfg.fetchImpl ?? fetch;
  const sampleRate = cfg.sampleRate ?? speechSampleRate;
  const defaultTrim = cfg.trimSilence ?? speechSilenceTrim;

  async function* streamSynthOnce(text: string, opts: SynthOptions): AsyncGenerator<Buffer> {
    const voice = mapSpeechVoice(opts.voice ?? "alloy");
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (cfg.speechApiKey) headers.authorization = `Bearer ${cfg.speechApiKey}`;
    const res = await fetchFn(`${cfg.synthUrl.replace(/\/+$/, "")}/synth`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        text,
        voice,
        model: cfg.speechModel ?? MODELS.speech,
        stream: true,
        sample_rate: opts.sampleRate ?? sampleRate,
        format: "pcm_s16le",
      }),
      signal: opts.signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => res.statusText);
      throw new Error(`MLX /synth failed (${res.status}): ${errText || res.statusText}`);
    }
    if (!res.body) return;

    const shouldTrim = opts.trimSilence ?? defaultTrim;
    const reader = res.body.getReader();
    let carry = Buffer.alloc(0);
    let started = !shouldTrim;
    let trailingTail = Buffer.alloc(0);
    // Keep a 150 ms trailing window (at 24 kHz = 3600 samples = 7200 bytes) so trailing silence can be trimmed cleanly.
    const tailKeepBytes = Math.max(480, Math.round((opts.sampleRate ?? sampleRate) * 0.15) * 2);

    try {
      while (true) {
        if (opts.signal?.aborted) break;
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        let chunk: Buffer = Buffer.concat([carry, Buffer.from(value)]);
        const rem = chunk.length % 2;
        if (rem) {
          carry = Buffer.from(chunk.subarray(chunk.length - 1));
          chunk = Buffer.from(chunk.subarray(0, chunk.length - 1));
        } else {
          carry = Buffer.alloc(0);
        }
        if (chunk.length === 0) continue;

        if (!started) {
          const trimmedLead = trimLeadingSilence(chunk);
          if (trimmedLead.length === 0) continue;
          started = true;
          chunk = trimmedLead;
        }

        if (shouldTrim) {
          const combined = Buffer.concat([trailingTail, chunk]);
          if (combined.length > tailKeepBytes) {
            const emitLen = combined.length - tailKeepBytes;
            const alignedEmit = emitLen - (emitLen % 2);
            if (alignedEmit > 0) yield Buffer.from(combined.subarray(0, alignedEmit));
            trailingTail = Buffer.from(combined.subarray(alignedEmit));
          } else {
            trailingTail = combined;
          }
        } else {
          yield chunk;
        }
      }
      if (!opts.signal?.aborted && shouldTrim && trailingTail.length > 0) {
        const trimmedEnd = trimTrailingSilence(trailingTail);
        if (trimmedEnd.length > 0) yield trimmedEnd;
      }
    } finally {
      try {
        await reader.cancel();
      } catch {}
    }
  }

  return {
    protocol: "vibherpunk-mlx",
    async transcribe(audio: Buffer, opts: TranscribeOptions = {}): Promise<string> {
      const mime = opts.mime ?? "audio/webm";
      const filename = opts.filename ?? `speech.${extForMime(mime)}`;
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(audio)], { type: mime }), filename);
      form.append("model", cfg.transcribeModel ?? MODELS.transcribe);
      const headers: Record<string, string> = {};
      if (cfg.transcribeApiKey) headers.authorization = `Bearer ${cfg.transcribeApiKey}`;
      const res = await fetchFn(`${cfg.transcribeUrl.replace(/\/+$/, "")}/transcribe`, {
        method: "POST",
        headers,
        body: form,
        signal: opts.signal,
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => res.statusText);
        throw new Error(`MLX /transcribe failed (${res.status}): ${errText || res.statusText}`);
      }
      const data = (await res.json()) as { text?: string };
      return typeof data.text === "string" ? data.text.trim() : "";
    },
    async *synthesizePcmStream(text: string, opts: SynthOptions = {}): AsyncIterable<Buffer> {
      // Zero-audio retry: if the first attempt yields 0 non-empty bytes and was not aborted, retry once.
      for (let attempt = 0; attempt < 2; attempt++) {
        let emittedBytes = 0;
        for await (const chunk of streamSynthOnce(text, opts)) {
          emittedBytes += chunk.length;
          yield chunk;
        }
        if (emittedBytes > 0 || opts.signal?.aborted) return;
      }
      throw new Error("Speech synthesizer returned empty audio after retry.");
    },
    async synthesizeWav(text: string, opts: SynthOptions = {}): Promise<Buffer> {
      const chunks: Buffer[] = [];
      for await (const c of this.synthesizePcmStream(text, opts)) chunks.push(c);
      return pcm16ToWav(Buffer.concat(chunks), opts.sampleRate ?? sampleRate, 1);
    },
    async warm(): Promise<void> {
      await this.transcribe(silentWav(), { mime: "audio/wav", filename: "warm.wav" });
    },
  };
}

function trimLeadingSilence(pcm: Buffer, threshold = 180, padSamples = 240): Buffer {
  const sampleCount = Math.floor(pcm.length / 2);
  for (let i = 0; i < sampleCount; i++) {
    if (Math.abs(pcm.readInt16LE(i * 2)) >= threshold) {
      const start = Math.max(0, i - padSamples);
      return Buffer.from(pcm.subarray(start * 2, sampleCount * 2));
    }
  }
  return Buffer.alloc(0);
}

function trimTrailingSilence(pcm: Buffer, threshold = 180, padSamples = 240): Buffer {
  const sampleCount = Math.floor(pcm.length / 2);
  for (let i = sampleCount - 1; i >= 0; i--) {
    if (Math.abs(pcm.readInt16LE(i * 2)) >= threshold) {
      const end = Math.min(sampleCount, i + padSamples + 1);
      return Buffer.from(pcm.subarray(0, end * 2));
    }
  }
  return Buffer.alloc(0);
}

export function createOpenAiSpeechProvider(): SpeechProvider {
  return {
    protocol: "openai",
    async transcribe(audio: Buffer, opts: TranscribeOptions = {}): Promise<string> {
      const mime = opts.mime ?? "audio/webm";
      const filename = opts.filename ?? `speech.${extForMime(mime)}`;
      const file = new File([new Uint8Array(audio)], filename, { type: mime });
      const res = await transcribeOpenai.audio.transcriptions.create({ model: MODELS.transcribe, file }, opts.signal ? { signal: opts.signal } : undefined);
      return (res.text ?? "").trim();
    },
    async synthesizeWav(text: string, opts: SynthOptions = {}): Promise<Buffer> {
      const res = await speechOpenai.audio.speech.create(
        {
          model: MODELS.speech,
          voice: mapSpeechVoice(opts.voice ?? "alloy") as any,
          input: text,
          response_format: "wav",
        },
        opts.signal ? { signal: opts.signal } : undefined,
      );
      return Buffer.from(await res.arrayBuffer());
    },
    async *synthesizePcmStream(text: string, opts: SynthOptions = {}): AsyncIterable<Buffer> {
      const wav = await this.synthesizeWav(text, opts);
      const { pcm } = wavToPcm16(wav);
      const cleaned = opts.trimSilence ? trimSilencePcm16(pcm) : pcm;
      if (cleaned.length > 0) {
        // Chunk into 200 ms frames (24 kHz * 0.2s * 2 bytes = 9600 bytes) for progressive streaming.
        const chunkBytes = 9600;
        for (let offset = 0; offset < cleaned.length; offset += chunkBytes) {
          if (opts.signal?.aborted) return;
          yield Buffer.from(cleaned.subarray(offset, Math.min(cleaned.length, offset + chunkBytes)));
        }
      }
    },
    async warm(): Promise<void> {
      const file = new File([silentWav()], "warm.wav", { type: "audio/wav" });
      await transcribeOpenai.audio.transcriptions.create({ model: MODELS.transcribe, file });
    },
  };
}

let cachedProvider: SpeechProvider | null = null;

export function getSpeechProvider(protocol: SpeechProtocol = speechProtocol): SpeechProvider {
  if (cachedProvider && cachedProvider.protocol === protocol) return cachedProvider;
  if (protocol === "vibherpunk-mlx") {
    const tUrl = stripBaseV1(transcribeBaseUrl) ?? stripBaseV1(audioBaseUrl) ?? stripBaseV1(openaiBaseUrl) ?? "http://127.0.0.1:18082";
    const sUrl = stripBaseV1(speechBaseUrl) ?? stripBaseV1(audioBaseUrl) ?? stripBaseV1(openaiBaseUrl) ?? "http://127.0.0.1:18083";
    cachedProvider = createVibherpunkMlxProvider({
      transcribeUrl: tUrl,
      synthUrl: sUrl,
      transcribeApiKey,
      speechApiKey,
    });
  } else {
    cachedProvider = createOpenAiSpeechProvider();
  }
  return cachedProvider;
}
