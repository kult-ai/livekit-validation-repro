/**
 * tts-direct.ts — ElevenLabs streaming TTS → direct captureFrame path.
 *
 * Streams PCM from ElevenLabs and pushes frames through the session's
 * SyncedAudioOutput (session.output.audio) via captureFrame().
 *
 * Returns { frameCount, durationMs, aborted }.
 */

import { AudioFrame } from "@livekit/rtc-node";
import type { voice } from "@livekit/agents";

const CHANNELS = 1;
const BYTES_PER_SAMPLE = 2;
const FRAME_DURATION_MS = 20;
const OUTPUT_SAMPLE_RATE = 24000;
const SAMPLES_PER_FRAME = (OUTPUT_SAMPLE_RATE * FRAME_DURATION_MS) / 1000;
const BYTES_PER_FRAME = SAMPLES_PER_FRAME * BYTES_PER_SAMPLE;

export interface DirectTTSResult {
  frameCount: number;
  durationMs: number;
  aborted: boolean;
}

export interface DirectTTSOptions {
  apiKey: string;
  voiceId: string;
  model?: string;
}

export async function speakDirect(
  text: string,
  session: voice.AgentSession,
  options: DirectTTSOptions,
  signal?: AbortSignal,
): Promise<DirectTTSResult> {
  const { apiKey, voiceId, model = "eleven_flash_v2_5" } = options;

  // SyncedAudioOutput: keeps segment synchronizer in sync.
  // Bypassing to raw ParticipantAudioOutput corrupts subsequent LiveKit-pipeline speeches.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const audioOutput = (session.output as any)?.audio;
  if (!audioOutput || typeof audioOutput.captureFrame !== "function") {
    console.error("[tts-direct] No captureFrame on session.output.audio");
    return { frameCount: 0, durationMs: 0, aborted: false };
  }

  const ac = new AbortController();
  if (signal) signal.addEventListener("abort", () => ac.abort(), { once: true });

  const t0 = Date.now();

  const url = `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}/stream?output_format=pcm_${OUTPUT_SAMPLE_RATE}`;
  let resp: Response;
  try {
    resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "xi-api-key": apiKey,
      },
      body: JSON.stringify({
        text,
        model_id: model,
        voice_settings: { stability: 0.30, similarity_boost: 0.85, speed: 1.10 },
      }),
      signal: ac.signal,
    });
  } catch (err) {
    if (ac.signal.aborted) return { frameCount: 0, durationMs: Date.now() - t0, aborted: true };
    console.error("[tts-direct] fetch error:", err);
    return { frameCount: 0, durationMs: 0, aborted: false };
  }

  if (!resp.ok) {
    const body = await resp.text().catch(() => "(unreadable)");
    console.error(`[tts-direct] ElevenLabs error ${resp.status}: ${body}`);
    return { frameCount: 0, durationMs: 0, aborted: false };
  }

  const reader = resp.body!.getReader();
  let buffer = Buffer.alloc(0);
  let frameCount = 0;
  let firstFrameMs: number | null = null;

  try {
    // eslint-disable-next-line no-constant-condition
    while (true) {
      if (ac.signal.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;

      buffer = Buffer.concat([buffer, Buffer.from(value)]);

      while (buffer.length >= BYTES_PER_FRAME) {
        if (ac.signal.aborted) break;

        const aligned = new ArrayBuffer(BYTES_PER_FRAME);
        const view = new Uint8Array(aligned);
        view.set(buffer.subarray(0, BYTES_PER_FRAME));
        buffer = buffer.subarray(BYTES_PER_FRAME);

        const int16 = new Int16Array(aligned);
        const frame = new AudioFrame(int16, OUTPUT_SAMPLE_RATE, CHANNELS, SAMPLES_PER_FRAME);
        await audioOutput.captureFrame(frame);
        frameCount++;

        if (firstFrameMs === null) {
          firstFrameMs = Date.now() - t0;
          console.log(`[tts-direct] First frame pushed at ${firstFrameMs}ms`);
        }
      }

      if (ac.signal.aborted) break;
    }

    // Flush remaining partial frame on normal completion
    if (!ac.signal.aborted && buffer.length > 0) {
      const aligned = new ArrayBuffer(BYTES_PER_FRAME);
      const view = new Uint8Array(aligned);
      view.set(buffer.subarray(0, Math.min(buffer.length, BYTES_PER_FRAME)));
      const int16 = new Int16Array(aligned);
      const frame = new AudioFrame(int16, OUTPUT_SAMPLE_RATE, CHANNELS, SAMPLES_PER_FRAME);
      await audioOutput.captureFrame(frame);
      frameCount++;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if (typeof (audioOutput as any).flush === "function") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (audioOutput as any).flush();
    }
  } catch (err) {
    if (!ac.signal.aborted) {
      console.error("[tts-direct] stream error:", err);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if (typeof (audioOutput as any).flush === "function") {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (audioOutput as any).flush();
    }
  }

  const durationMs = Date.now() - t0;
  const aborted = ac.signal.aborted;
  console.log(
    `[tts-direct] ${aborted ? "Aborted" : "Complete"}: ${frameCount} frames, ${durationMs}ms`,
  );

  return { frameCount, durationMs, aborted };
}
