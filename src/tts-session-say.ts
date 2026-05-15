/**
 * tts-session-say.ts — ElevenLabs streaming TTS → session.say(audio) path.
 *
 * Same PCM source as tts-direct.ts, but delivered via session.say(audio)
 * instead of captureFrame.
 *
 * Signature used:
 *   session.say(text: string, { audio: ReadableStream<AudioFrame>, allowInterruptions, addToChatCtx })
 *
 * IMPORTANT: `addToChatCtx` is set to false here because:
 *   - V1 uses the private _chatCtx path after this call
 *   - V3/V3-clean use updateChatCtx after this call
 *   Setting addToChatCtx: true would double-insert the assistant turn.
 *
 * Returns { frameCount, durationMs, aborted } — frameCount is estimated from
 * bytes fetched since we don't push frames directly; durationMs is wall time.
 */

import { AudioFrame } from "@livekit/rtc-node";
import type { voice } from "@livekit/agents";

const CHANNELS = 1;
const BYTES_PER_SAMPLE = 2;
const FRAME_DURATION_MS = 20;
const OUTPUT_SAMPLE_RATE = 24000;
const SAMPLES_PER_FRAME = (OUTPUT_SAMPLE_RATE * FRAME_DURATION_MS) / 1000;
const BYTES_PER_FRAME = SAMPLES_PER_FRAME * BYTES_PER_SAMPLE;

export interface SessionSayResult {
  frameCount: number;
  durationMs: number;
  aborted: boolean;
}

export interface SessionSayOptions {
  apiKey: string;
  voiceId: string;
  model?: string;
}

/**
 * Stream ElevenLabs PCM audio via session.say(text, { audio: ReadableStream<AudioFrame> }).
 *
 * The ReadableStream<AudioFrame> is built from the same ElevenLabs endpoint as
 * tts-direct.ts. Frames are enqueued into the stream as they arrive; the stream
 * is closed when ElevenLabs finishes or the abort signal fires.
 */
export async function speakViaSay(
  text: string,
  session: voice.AgentSession,
  options: SessionSayOptions,
  signal?: AbortSignal,
): Promise<SessionSayResult> {
  const { apiKey, voiceId, model = "eleven_flash_v2_5" } = options;

  const ac = new AbortController();
  if (signal) signal.addEventListener("abort", () => ac.abort(), { once: true });

  const t0 = Date.now();
  let frameCount = 0;
  let firstFrameMs: number | null = null;

  // Build a ReadableStream<AudioFrame> that drains ElevenLabs PCM.
  // The stream controller is stored in an object wrapper to satisfy TypeScript's
  // control-flow analysis (avoids the "never" inference from inline assignment).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ctrl: { value: ReadableStreamDefaultController<any> | null } = { value: null };
  let streamError: unknown = null;
  let streamDone = false;

  const audioStream = new ReadableStream<AudioFrame>({
    start(controller) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ctrl.value = controller as ReadableStreamDefaultController<any>;
    },
    cancel() {
      ac.abort();
    },
  });

  // Fire-and-forget fetch task — populates the stream asynchronously
  const fetchTask = (async () => {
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
      if (!ac.signal.aborted) {
        streamError = err;
        console.error("[tts-session-say] fetch error:", err);
      }
      ctrl.value?.close();
      streamDone = true;
      return;
    }

    if (!resp.ok) {
      const body = await resp.text().catch(() => "(unreadable)");
      streamError = new Error(`ElevenLabs error ${resp.status}: ${body}`);
      console.error(`[tts-session-say] ${streamError}`);
      ctrl.value?.close();
      streamDone = true;
      return;
    }

    const reader = resp.body!.getReader();
    let buffer = Buffer.alloc(0);

    try {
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
          ctrl.value?.enqueue(frame);
          frameCount++;

          if (firstFrameMs === null) {
            firstFrameMs = Date.now() - t0;
            console.log(`[tts-session-say] First frame enqueued at ${firstFrameMs}ms`);
          }
        }

        if (ac.signal.aborted) break;
      }

      // Flush remaining partial frame
      if (!ac.signal.aborted && buffer.length > 0) {
        const aligned = new ArrayBuffer(BYTES_PER_FRAME);
        const view = new Uint8Array(aligned);
        view.set(buffer.subarray(0, Math.min(buffer.length, BYTES_PER_FRAME)));
        const int16 = new Int16Array(aligned);
        const frame = new AudioFrame(int16, OUTPUT_SAMPLE_RATE, CHANNELS, SAMPLES_PER_FRAME);
        ctrl.value?.enqueue(frame);
        frameCount++;
      }
    } catch (err) {
      if (!ac.signal.aborted) {
        streamError = err;
        console.error("[tts-session-say] stream error:", err);
      }
    } finally {
      ctrl.value?.close();
      streamDone = true;
    }
  })();

  // Call session.say() with the audio stream.
  // text is required even when audio is provided — it's the transcript for chatCtx.
  // We pass addToChatCtx: false to avoid double-insertion (agent.ts handles chatCtx separately).
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const speechHandle = (session as any).say(text, {
      audio: audioStream,
      allowInterruptions: true,
      addToChatCtx: false,
    });

    // Wait for the speech handle to complete (or for fetch to finish)
    if (speechHandle && typeof speechHandle.then === "function") {
      await Promise.race([
        speechHandle,
        // Fallback: wait for fetch task to finish
        fetchTask.then(() => new Promise<void>((r) => setTimeout(r, 500))),
      ]);
    } else {
      // session.say returns a SpeechHandle (not a Promise) — wait for fetch
      await fetchTask;
    }
  } catch (err) {
    if (!ac.signal.aborted) {
      console.error("[tts-session-say] session.say error:", err);
      streamError = err;
    }
    // Ensure fetch is cancelled
    ac.abort();
    await fetchTask.catch(() => {});
  }

  // Also wait for fetch to finish if it hasn't already
  if (!streamDone) {
    await fetchTask.catch(() => {});
  }

  const durationMs = Date.now() - t0;
  const aborted = ac.signal.aborted;
  console.log(
    `[tts-session-say] ${aborted ? "Aborted" : streamError ? "Error" : "Complete"}: ` +
    `${frameCount} frames, ${durationMs}ms`,
  );

  if (streamError && !aborted) {
    return { frameCount: 0, durationMs, aborted: false };
  }

  return { frameCount, durationMs, aborted };
}
