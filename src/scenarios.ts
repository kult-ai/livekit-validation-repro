/**
 * scenarios.ts — S1 scenario script (S1 only at this stage; S2/S3 in Task 4).
 *
 * Provides RoomCapture (handles audio + transcription from the agent room)
 * and runS1 (scenario orchestration: connect, publish, wait, capture observables).
 */

import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

import {
  Room,
  RoomEvent,
  LocalAudioTrack,
  AudioSource,
  AudioFrame,
  AudioStream,
  TrackPublishOptions,
  TrackSource,
  TrackKind,
  type RemoteTrack,
  type RemoteParticipant,
} from "@livekit/rtc-node";
import { AccessToken } from "livekit-server-sdk";

import type { RunResult } from "./observables.js";
import {
  recordAudioBlockCount,
  recordNextTurnResponse,
  recordToolCallIdsState,
  recordChatCtxState,
  recordChatCtxAssertion,
  recordChatCtxResponseAssertion,
} from "./observables.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUDIO_DIR = path.join(__dirname, "..", "audio");

const SAMPLE_RATE = 24000;
const CHANNELS = 1;
const FRAME_DURATION_MS = 20;
const SAMPLES_PER_FRAME = (SAMPLE_RATE * FRAME_DURATION_MS) / 1000;
const SILENCE_THRESHOLD_AMPLITUDE = 200; // RMS threshold for "silence" detection

export interface ScenarioConfig {
  livekitUrl: string;
  apiKey: string;
  apiSecret: string;
  roomName: string;
  result: RunResult;
  getLkSession?: () => unknown;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getCurrentAgent?: () => any;
  /**
   * S2 only: callback that aborts the currently in-flight TTS stream.
   * Set by buildAgent (sessionRef.abortCurrentTts). The scenario calls this
   * after the 1500ms barge-in wait to interrupt mid-stream.
   */
  getAbortCurrentTts?: () => (() => void) | null;
}

// ---------------------------------------------------------------------------
// Audio + transcript capture
// ---------------------------------------------------------------------------

interface TurnResult {
  frameCount: number;
  durationMs: number;
  audioBlocks: number;
  transcript: string | null;
  firstFrameMs: number | null;
}

/**
 * RoomCapture: subscribes to agent audio tracks and transcription streams.
 * Runs continuously; callers query it per-turn via waitForSilence().
 */
class RoomCapture {
  private room: Room;
  private frameCount = 0;
  private lastAudioMs = 0;
  private firstFrameMs: number | null = null;
  private audioBlocks = 0;
  private inBlock = false;
  private lastBlockEndMs = 0;
  private transcripts: string[] = [];
  private captureStartMs = 0;
  private readonly BLOCK_GAP_MS = 500;
  private readonly SILENCE_AMPLITUDE = SILENCE_THRESHOLD_AMPLITUDE;

  constructor(room: Room) {
    this.room = room;
    this._setupTrackHandlers();
    this._setupTranscriptionHandler();
  }

  private _setupTrackHandlers(): void {
    // Handle newly subscribed tracks
    this.room.on(
      RoomEvent.TrackSubscribed,
      (track: RemoteTrack, _pub: unknown, participant: RemoteParticipant) => {
        if (!participant.identity.startsWith("repro-agent")) return;
        if (track.kind !== TrackKind.KIND_AUDIO) return;
        this._consumeAudioTrack(track);
      },
    );
  }

  private _consumeAudioTrack(track: RemoteTrack): void {
    const stream = new AudioStream(track, {
      sampleRate: SAMPLE_RATE,
      numChannels: 1,
    });
    (async () => {
      // AudioStream extends ReadableStream<AudioFrame>; supports async iteration at runtime
      for await (const frameEvent of stream as unknown as AsyncIterable<unknown>) {
        const frame = frameEvent as { data?: Int16Array };
        const data = frame?.data;
        if (!data || data.length === 0) continue;

        // Compute RMS amplitude for silence detection
        let sumSq = 0;
        for (let i = 0; i < data.length; i++) {
          const s = data[i] ?? 0;
          sumSq += s * s;
        }
        const rms = Math.sqrt(sumSq / data.length);
        const isSilent = rms < this.SILENCE_AMPLITUDE;

        if (!isSilent) {
          const now = Date.now();
          this.frameCount++;
          this.lastAudioMs = now;

          if (this.firstFrameMs === null && this.captureStartMs > 0) {
            this.firstFrameMs = now - this.captureStartMs;
          }

          if (!this.inBlock) {
            const sinceLastBlock = this.lastBlockEndMs > 0
              ? now - this.lastBlockEndMs
              : Infinity;
            if (sinceLastBlock > this.BLOCK_GAP_MS || this.audioBlocks === 0) {
              this.audioBlocks++;
            }
            this.inBlock = true;
          }
        } else {
          if (this.inBlock) {
            const now = Date.now();
            const silenceSince = now - this.lastAudioMs;
            if (silenceSince > this.BLOCK_GAP_MS) {
              this.inBlock = false;
              this.lastBlockEndMs = now;
            }
          }
        }
      }
    })().catch(() => {});
  }

  private _setupTranscriptionHandler(): void {
    try {
      this.room.registerTextStreamHandler("lk.transcription", async (reader, info) => {
        if (!info.identity.startsWith("repro-agent")) return;
        let text = "";
        for await (const chunk of reader) {
          text += chunk;
        }
        try {
          const parsed = JSON.parse(text) as {
            text?: string;
            segments?: Array<{ text?: string }>;
          };
          if (parsed.text) this.transcripts.push(parsed.text);
          else if (parsed.segments) {
            const t = parsed.segments.map((s) => s.text ?? "").join(" ").trim();
            if (t) this.transcripts.push(t);
          }
        } catch {
          if (text.trim()) this.transcripts.push(text.trim());
        }
      });
    } catch {
      // Handler already registered — ignore (happens on second call)
    }
  }

  /**
   * Begin a new capture window. Resets per-turn counters.
   */
  beginTurn(): void {
    this.frameCount = 0;
    this.lastAudioMs = Date.now();
    this.firstFrameMs = null;
    this.audioBlocks = 0;
    this.inBlock = false;
    this.lastBlockEndMs = 0;
    this.transcripts = [];
    this.captureStartMs = Date.now();
  }

  /**
   * Wait until the first non-silent audio frame is received (or timeout).
   * Used by S2 to start the barge-in countdown only after the agent begins speaking.
   */
  waitForFirstFrame(timeoutMs = 30_000): Promise<{ firstFrameMs: number | null }> {
    return new Promise((resolve) => {
      const deadline = Date.now() + timeoutMs;
      const check = setInterval(() => {
        if (this.firstFrameMs !== null) {
          clearInterval(check);
          resolve({ firstFrameMs: this.firstFrameMs });
        } else if (Date.now() > deadline) {
          clearInterval(check);
          resolve({ firstFrameMs: null });
        }
      }, 50);
    });
  }

  /**
   * Return the wall-clock timestamp of the last received non-silent audio frame.
   * Used by S2 to compute interrupt latency.
   */
  getLastAudioMs(): number {
    return this.lastAudioMs;
  }

  /**
   * Wait until silence is detected (agent has stopped speaking).
   */
  async waitForSilence(options: {
    silenceMs?: number;
    timeoutMs?: number;
  } = {}): Promise<TurnResult> {
    const silenceMs = options.silenceMs ?? 1200;
    const timeoutMs = options.timeoutMs ?? 35_000;
    const startMs = Date.now();

    return new Promise((resolve) => {
      const check = setInterval(() => {
        const now = Date.now();
        const elapsed = now - startMs;
        const silenceSince = now - Math.max(this.lastAudioMs, startMs);

        // Mark block end if we were in one
        if (this.inBlock && silenceSince > this.BLOCK_GAP_MS) {
          this.inBlock = false;
          this.lastBlockEndMs = now;
        }

        // Done: got audio and silence long enough
        if (this.frameCount > 0 && silenceSince > silenceMs) {
          clearInterval(check);
          clearTimeout(timeout);
          resolve(this._currentResult());
          return;
        }

        if (elapsed > timeoutMs) {
          clearInterval(check);
          clearTimeout(timeout);
          resolve(this._currentResult());
        }
      }, 100);

      const timeout = setTimeout(() => {
        clearInterval(check);
        resolve(this._currentResult());
      }, timeoutMs);
    });
  }

  private _currentResult(): TurnResult {
    return {
      frameCount: this.frameCount,
      durationMs: this.lastBlockEndMs > 0
        ? this.lastBlockEndMs - this.captureStartMs
        : Date.now() - this.captureStartMs,
      audioBlocks: this.inBlock ? this.audioBlocks : this.audioBlocks,
      transcript: this.transcripts.length > 0 ? this.transcripts.join(" ") : null,
      firstFrameMs: this.firstFrameMs,
    };
  }
}

// ---------------------------------------------------------------------------
// WAV loading
// ---------------------------------------------------------------------------

/** Load a WAV file and return raw PCM (16-bit, 24kHz mono). Strips 44-byte header. */
function loadWav(filename: string): Buffer {
  const p = path.join(AUDIO_DIR, filename);
  if (!fs.existsSync(p)) {
    throw new Error(
      `Audio file not found: ${p}. Run 'pnpm exec tsx src/gen-audio.ts' first.`,
    );
  }
  const raw = fs.readFileSync(p);
  return raw.subarray(44); // Skip standard WAV header
}

/** Publish PCM buffer to the room via an AudioSource */
async function publishAudio(source: AudioSource, pcm: Buffer): Promise<void> {
  const samples = new Int16Array(
    pcm.buffer,
    pcm.byteOffset,
    pcm.byteLength / 2,
  );
  for (let i = 0; i < samples.length; i += SAMPLES_PER_FRAME) {
    const chunk = samples.slice(i, i + SAMPLES_PER_FRAME);
    const frame = new AudioFrame(chunk, SAMPLE_RATE, CHANNELS, chunk.length);
    await source.captureFrame(frame);
  }
}

/** Connect to LiveKit room as synthetic user participant */
async function connectUser(config: ScenarioConfig): Promise<{
  room: Room;
  source: AudioSource;
  capture: RoomCapture;
}> {
  const at = new AccessToken(config.apiKey, config.apiSecret, {
    identity: "repro-user",
  });
  at.addGrant({
    roomJoin: true,
    room: config.roomName,
    canPublish: true,
    canSubscribe: true,
  });
  const token = await at.toJwt();

  const room = new Room();

  // Set up capture BEFORE connecting so we don't miss TrackSubscribed events
  const capture = new RoomCapture(room);

  await room.connect(config.livekitUrl, token, {
    autoSubscribe: true,
    dynacast: false,
  });
  console.log(`[scenarios] Connected to room: ${config.roomName}`);

  // Pre-publish audio track (Gemini wires up forwarding on tracks present at session start)
  const source = new AudioSource(SAMPLE_RATE, CHANNELS);
  const track = LocalAudioTrack.createAudioTrack("microphone", source);
  const opts = new TrackPublishOptions();
  opts.source = TrackSource.SOURCE_MICROPHONE;
  await room.localParticipant?.publishTrack(track, opts);
  console.log("[scenarios] Audio track published");

  return { room, source, capture };
}

// ---------------------------------------------------------------------------
// S1 Scenario
// ---------------------------------------------------------------------------

export async function runS1(config: ScenarioConfig): Promise<void> {
  const { result, getLkSession, getCurrentAgent } = config;

  let room: Room | null = null;
  let source: AudioSource | null = null;

  try {
    const phrase1Pcm = loadWav("s1-strongest-weapon.wav");
    const phrase2Pcm = loadWav("s1-tell-me-more.wav");

    const connected = await connectUser(config);
    room = connected.room;
    source = connected.source;
    const capture = connected.capture;

    // Give agent session time to initialize
    console.log("[scenarios] Waiting for agent session...");
    await new Promise<void>((r) => setTimeout(r, 3000));

    // --- Turn 1: "What's the strongest weapon?" ---
    console.log("[scenarios] [Turn 1] Publishing phrase 1...");
    capture.beginTurn();
    await publishAudio(source, phrase1Pcm);

    console.log("[scenarios] Waiting for agent response (turn 1)...");
    const turn1 = await capture.waitForSilence({ silenceMs: 1200, timeoutMs: 40_000 });

    // TTFV: firstFrameMs is relative to capture.beginTurn(), called just before publishAudio
    if (turn1.firstFrameMs !== null) {
      result.ttfvMs = turn1.firstFrameMs;
      const bound = result.scenario === "S3" ? 6000 : 4000;
      result.latency_within_bound = turn1.firstFrameMs <= bound;
      console.log(`[scenarios] TTFV: ${turn1.firstFrameMs}ms (bound: ${bound}ms)`);
    }

    console.log(
      `[scenarios] Turn 1: ${turn1.frameCount} frames, ${turn1.audioBlocks} blocks, ` +
        `ttfv=${turn1.firstFrameMs}ms, transcript="${turn1.transcript ?? "(none)"}"`,
    );

    recordAudioBlockCount(result, turn1.audioBlocks);

    if (getLkSession) {
      recordToolCallIdsState(result, getLkSession());
    }

    // --- Turn 2: "Tell me more" ---
    console.log("[scenarios] [Turn 2] Publishing phrase 2...");
    capture.beginTurn();
    await publishAudio(source, phrase2Pcm);

    console.log("[scenarios] Waiting for agent response (turn 2)...");
    const turn2 = await capture.waitForSilence({ silenceMs: 1200, timeoutMs: 20_000 });

    console.log(
      `[scenarios] Turn 2: ${turn2.frameCount} frames, transcript="${turn2.transcript ?? "(none)"}"`,
    );

    recordNextTurnResponse(
      result,
      turn2.transcript ?? (turn2.frameCount > 0 ? "(audio only)" : null),
    );

    if (getCurrentAgent) {
      recordChatCtxState(result, getCurrentAgent());
    }
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
    console.error("[scenarios] S1 error:", err);
  } finally {
    if (source) await source.close().catch(() => {});
    if (room) await room.disconnect().catch(() => {});
    console.log("[scenarios] Disconnected");
  }
}

// ---------------------------------------------------------------------------
// S2 Scenario — Mid-stream interrupt
// ---------------------------------------------------------------------------

/**
 * S2: Publish phrase 1 ("What's the strongest weapon?"), wait until agent starts
 * speaking, wait 1500ms more, then publish the barge-in clip ("Wait, stop") and
 * abort the in-flight TTS. Measures how long it takes for agent audio to stop
 * after the interrupt is published (interrupt latency).
 *
 * No follow-up turn — captures: audio emitted, interrupt latency, no deadlock.
 */
export async function runS2(config: ScenarioConfig): Promise<void> {
  const { result, getLkSession, getAbortCurrentTts } = config;

  let room: Room | null = null;
  let source: AudioSource | null = null;

  try {
    const phrase1Pcm = loadWav("s1-strongest-weapon.wav");
    const bargeInPcm = loadWav("s2-wait-stop.wav");

    const connected = await connectUser(config);
    room = connected.room;
    source = connected.source;
    const capture = connected.capture;

    // Give agent session time to initialize
    console.log("[scenarios] [S2] Waiting for agent session...");
    await new Promise<void>((r) => setTimeout(r, 3000));

    // --- Turn 1: "What's the strongest weapon?" ---
    console.log("[scenarios] [S2] Publishing phrase 1...");
    capture.beginTurn();
    await publishAudio(source, phrase1Pcm);

    // Wait for agent to START speaking (first non-silent frame)
    console.log("[scenarios] [S2] Waiting for first agent audio frame...");
    const { firstFrameMs } = await capture.waitForFirstFrame(30_000);

    if (firstFrameMs === null) {
      console.warn("[scenarios] [S2] Timed out waiting for first agent audio frame");
      result.error = "S2: no agent audio received before barge-in window";
    } else {
      console.log(`[scenarios] [S2] First frame at ${firstFrameMs}ms — waiting 1500ms before barge-in`);

      // Record TTFV before we interrupt
      result.ttfvMs = firstFrameMs;
      result.latency_within_bound = firstFrameMs <= 4000;

      // Wait 1500ms into agent speech before interrupting
      await new Promise<void>((r) => setTimeout(r, 1500));

      // Record the time we start publishing the interrupt audio
      const interruptPublishMs = Date.now();

      // Abort the in-flight TTS stream
      const abortFn = getAbortCurrentTts?.();
      if (abortFn) {
        abortFn();
        console.log("[scenarios] [S2] TTS abort called");
      } else {
        console.warn("[scenarios] [S2] No abort function available — interrupt won't stop TTS early");
      }

      // Publish the barge-in audio to the room (triggers LiveKit's VAD interrupt path)
      console.log("[scenarios] [S2] Publishing barge-in clip...");
      await publishAudio(source, bargeInPcm);

      // Wait a short window for agent audio to stop after the interrupt
      // (max 3s — if still speaking after 3s it's a deadlock signal)
      await new Promise<void>((r) => setTimeout(r, 3000));

      // Compute interrupt latency: from interrupt publish to last agent audio frame
      const lastAudioMs = capture.getLastAudioMs();
      const interruptLatency = lastAudioMs - interruptPublishMs;
      result.interruptLatencyMs = interruptLatency > 0 ? interruptLatency : 0;
      console.log(`[scenarios] [S2] Interrupt latency: ${result.interruptLatencyMs}ms`);
    }

    // Record audio block state (should be 1 block for S2 — the initial response)
    const turn1Result = await capture.waitForSilence({ silenceMs: 800, timeoutMs: 1000 });
    recordAudioBlockCount(result, turn1Result.audioBlocks);

    if (getLkSession) {
      recordToolCallIdsState(result, getLkSession());
    }

    // S2 has no follow-up turn — mark gemini_accepts_next_turn as null via no-op
    // (stays false by default; S2 doesn't test this observable meaningfully)
    console.log(`[scenarios] [S2] Done: ${turn1Result.frameCount} frames, ${turn1Result.audioBlocks} blocks`);
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
    console.error("[scenarios] S2 error:", err);
  } finally {
    if (source) await source.close().catch(() => {});
    if (room) await room.disconnect().catch(() => {});
    console.log("[scenarios] [S2] Disconnected");
  }
}

// ---------------------------------------------------------------------------
// S3 Scenario — Dependent follow-up
// ---------------------------------------------------------------------------

/**
 * S3: Publish phrase 1 ("What's the strongest weapon?"), wait for full response,
 * then publish "How do I get it?" — a question that requires remembering the agent
 * answered "Kusarigama". If chat-ctx isn't propagated the agent won't know what
 * "it" refers to. Captures the chat_ctx_assertion_passes observable.
 */
export async function runS3(config: ScenarioConfig): Promise<void> {
  const { result, getLkSession, getCurrentAgent } = config;

  let room: Room | null = null;
  let source: AudioSource | null = null;

  try {
    const phrase1Pcm = loadWav("s1-strongest-weapon.wav");
    const phrase2Pcm = loadWav("s3-how-do-i-get-it.wav");

    const connected = await connectUser(config);
    room = connected.room;
    source = connected.source;
    const capture = connected.capture;

    // Give agent session time to initialize
    console.log("[scenarios] [S3] Waiting for agent session...");
    await new Promise<void>((r) => setTimeout(r, 3000));

    // --- Turn 1: "What's the strongest weapon?" ---
    console.log("[scenarios] [S3] [Turn 1] Publishing phrase 1...");
    capture.beginTurn();
    await publishAudio(source, phrase1Pcm);

    console.log("[scenarios] [S3] Waiting for agent response (turn 1)...");
    const turn1 = await capture.waitForSilence({ silenceMs: 1200, timeoutMs: 40_000 });

    // TTFV from turn 1
    if (turn1.firstFrameMs !== null) {
      result.ttfvMs = turn1.firstFrameMs;
      result.latency_within_bound = turn1.firstFrameMs <= 6000; // S3 uses 6s bound
    }

    console.log(
      `[scenarios] [S3] Turn 1: ${turn1.frameCount} frames, ${turn1.audioBlocks} blocks, ` +
        `ttfv=${turn1.firstFrameMs}ms, transcript="${turn1.transcript ?? "(none)"}"`,
    );

    recordAudioBlockCount(result, turn1.audioBlocks);

    if (getLkSession) {
      recordToolCallIdsState(result, getLkSession());
    }

    // --- Turn 2: "How do I get it?" (dependent follow-up) ---
    console.log("[scenarios] [S3] [Turn 2] Publishing phrase 2 (dependent follow-up)...");
    capture.beginTurn();
    await publishAudio(source, phrase2Pcm);

    console.log("[scenarios] [S3] Waiting for agent response (turn 2)...");
    const turn2 = await capture.waitForSilence({ silenceMs: 1200, timeoutMs: 30_000 });

    const followupTranscript =
      turn2.transcript ?? (turn2.frameCount > 0 ? "(audio only)" : null);

    console.log(
      `[scenarios] [S3] Turn 2: ${turn2.frameCount} frames, ` +
        `transcript="${followupTranscript ?? "(none)"}"`,
    );

    recordNextTurnResponse(result, followupTranscript);

    // S3's chat-ctx assertions:
    //   1. chat_ctx_assertion_passes (query-based, original): checks slowLookupQuery for "kusarigama"
    //      + fallback transcript check. Populated by recordChatCtxAssertion.
    //   2. chat_ctx_assertion_response_passes (response-based, new): checks whether the agent's
    //      SPOKEN turn-2 transcript contains "Kusarigama" or an explicit referent with >10 tokens.
    //      Captures context propagation that surfaces in speech but not in the tool query.
    if (followupTranscript && followupTranscript !== "(audio only)") {
      // recordChatCtxAssertion also populates chat_ctx_assertion_response_passes internally.
      recordChatCtxAssertion(result, followupTranscript);
    } else if (turn2.transcript && turn2.transcript !== "(audio only)") {
      // Explicit transcript from the capture — use it for the response assertion even if
      // followupTranscript was overridden to "(audio only)".
      recordChatCtxAssertion(result, turn2.transcript);
    } else if (turn2.frameCount > 0) {
      // Audio-only response — can't assert on transcript
      console.warn("[scenarios] [S3] No transcript for turn 2 — both chat_ctx assertions stay false");
      // Ensure response assertion is explicitly set (stays false from createRunResult)
      recordChatCtxResponseAssertion(result, "");
    }

    if (getCurrentAgent) {
      recordChatCtxState(result, getCurrentAgent());
    }
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
    console.error("[scenarios] S3 error:", err);
  } finally {
    if (source) await source.close().catch(() => {});
    if (room) await room.disconnect().catch(() => {});
    console.log("[scenarios] [S3] Disconnected");
  }
}
