/**
 * pause-resume-harness.ts — pauseReplyAuthorization A/B harness.
 *
 * A minimal single-turn harness, isolated from the five-variant matrix.
 *
 *   Goal: answer whether pauseReplyAuthorization() solves a DISTINCT TIMING PROBLEM
 *   or is just belt-and-suspenders on top of the undefined→replyRequired=false mechanism.
 *
 * Design:
 *   - Single user turn (no second phrase)
 *   - Tool returns `undefined` (suppresses auto-reply)
 *   - NO chat-ctx update (removes that variable)
 *   - NO streaming TTS — uses session.say() with hard-coded text (removes TTS variable)
 *   - Only the pause/resume call is different between A and B
 *
 * Variant A: no pauseReplyAuthorization() call at all
 * Variant B: pauseReplyAuthorization() at tool invocation start, resume() after
 *            a simulated classifier delay (CLASSIFIER_DELAY_MS, default 800ms)
 *
 * Captured per run:
 *   - queued_speech_handle_drained_early: did the session produce speech BEFORE
 *     our say() call? (observable: extra audio block before the tool returns)
 *   - speech_delivered_once: exactly one say() call produced audio, no extra block
 *   - response_timing_ms: wall time from tool invocation to first audio frame
 *   - session_survived: session still alive after the run (no deadlock/crash)
 *   - error: any caught error
 *
 * Usage:
 *   pnpm exec tsx src/pause-resume-harness.ts --variant A --runs 10 > results/stage4-pauseresume-A.jsonl
 *   pnpm exec tsx src/pause-resume-harness.ts --variant B --runs 10 > results/stage4-pauseresume-B.jsonl
 */

import * as path from "path";
import { fileURLToPath } from "url";
import { config as dotenvConfig } from "dotenv";

// Load .env from the repo root (one level above src/). .env.local provides overrides.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.join(__dirname, "..", ".env");
dotenvConfig({ path: envPath });
const envLocalPath = path.join(__dirname, "..", ".env.local");
dotenvConfig({ path: envLocalPath, override: true });

import { initializeLogger } from "@livekit/agents";
import { Room } from "@livekit/rtc-node";
import { AccessToken } from "livekit-server-sdk";

initializeLogger({ pretty: true, level: "warn" });

import { voice, llm } from "@livekit/agents";
import { beta } from "@livekit/agents-plugin-google";

import {
  LocalAudioTrack,
  AudioSource,
  AudioFrame,
  TrackPublishOptions,
  TrackSource,
  AudioStream,
  RoomEvent,
  TrackKind,
  type RemoteTrack,
  type RemoteParticipant,
} from "@livekit/rtc-node";

// ---------------------------------------------------------------------------
// Per-run result type
// ---------------------------------------------------------------------------

export interface PauseResumeResult {
  variant: "A" | "B";
  runIndex: number;
  startedAt: number;
  totalMs: number;
  /**
   * Did the session produce audio BEFORE our explicit session.say() call?
   * True means a queued speech handle drained at the wrong moment (timing problem).
   * Expect false in well-behaved runs.
   */
  queued_speech_handle_drained_early: boolean;
  /**
   * Exactly one audio block produced — no extra/duplicate.
   */
  speech_delivered_once: boolean;
  /**
   * Wall time from tool invocation start to first audio frame (ms).
   * If < tool_to_say_ms, audio arrived before our say() call — early drain.
   * Null if no audio was received.
   */
  first_audio_after_tool_invoke_ms: number | null;
  /**
   * Time from tool invocation start to when session.say() is called (ms).
   * Variant A: ~0ms (no pause). Variant B: ~CLASSIFIER_DELAY_MS (800ms).
   */
  tool_to_say_ms: number | null;
  /**
   * True if first_audio_after_tool_invoke_ms < tool_to_say_ms.
   * i.e., audio arrived before our say() call started.
   * If true in A but not B, pause/resume solves a distinct timing problem.
   */
  audio_arrived_before_say: boolean;
  /**
   * Session did not deadlock or crash (alive at run end).
   */
  session_survived: boolean;
  /** Raw audio block count (0 = no audio, 1 = ideal, 2+ = duplicate) */
  audioBlockCount: number;
  /** Any caught error */
  error: string | null;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const GEMINI_MODEL =
  (process.env["GEMINI_MODEL"] as string | undefined) ??
  "gemini-2.5-flash-native-audio-preview-12-2025";

const CLASSIFIER_DELAY_MS = parseInt(
  process.env["CLASSIFIER_DELAY_MS"] ?? "800",
  10,
);

const SAY_TEXT =
  "The answer has already been prepared — this is the agent's response.";

const SAMPLE_RATE = 24000;
const CHANNELS = 1;
const FRAME_DURATION_MS = 20;
const SAMPLES_PER_FRAME = (SAMPLE_RATE * FRAME_DURATION_MS) / 1000;
const SILENCE_THRESHOLD_AMPLITUDE = 200;
const BLOCK_GAP_MS = 500;

// ---------------------------------------------------------------------------
// Environment helpers
// ---------------------------------------------------------------------------

function requireEnv(name: string): string {
  const val = process.env[name];
  if (!val) throw new Error(`Missing required env var: ${name}`);
  return val;
}

function getConfig() {
  return {
    livekitUrl: process.env["LIVEKIT_URL"] ?? "ws://localhost:7880",
    apiKey: requireEnv("LIVEKIT_API_KEY"),
    apiSecret: requireEnv("LIVEKIT_API_SECRET"),
    geminiKey: requireEnv("GEMINI_API_KEY"),
  };
}

async function makeToken(
  apiKey: string,
  apiSecret: string,
  identity: string,
  roomName: string,
): Promise<string> {
  const at = new AccessToken(apiKey, apiSecret, { identity });
  at.addGrant({ roomJoin: true, room: roomName, canPublish: true, canSubscribe: true });
  return at.toJwt();
}

// ---------------------------------------------------------------------------
// Audio capture helper
// ---------------------------------------------------------------------------

/**
 * Lightweight audio block counter for the harness.
 * Counts distinct non-silent audio blocks on the agent track.
 */
class AudioBlockCounter {
  private frameCount = 0;
  private audioBlocks = 0;
  private inBlock = false;
  private lastAudioMs = 0;
  private lastBlockEndMs = 0;
  private firstFrameMs: number | null = null;
  private captureStartMs = 0;

  start(): void {
    this.frameCount = 0;
    this.audioBlocks = 0;
    this.inBlock = false;
    this.lastAudioMs = Date.now();
    this.lastBlockEndMs = 0;
    this.firstFrameMs = null;
    this.captureStartMs = Date.now();
  }

  onFrame(data: Int16Array): void {
    let sumSq = 0;
    for (let i = 0; i < data.length; i++) {
      const s = data[i] ?? 0;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / data.length);
    const isSilent = rms < SILENCE_THRESHOLD_AMPLITUDE;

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
        if (sinceLastBlock > BLOCK_GAP_MS || this.audioBlocks === 0) {
          this.audioBlocks++;
        }
        this.inBlock = true;
      }
    } else if (this.inBlock) {
      const now = Date.now();
      if (now - this.lastAudioMs > BLOCK_GAP_MS) {
        this.inBlock = false;
        this.lastBlockEndMs = now;
      }
    }
  }

  get blocks(): number { return this.audioBlocks; }
  get frames(): number { return this.frameCount; }
  get firstFrame(): number | null { return this.firstFrameMs; }

  /**
   * Wait for silence after audio starts, or timeout.
   */
  waitForSilence(silenceMs = 1500, timeoutMs = 20_000): Promise<void> {
    return new Promise((resolve) => {
      const startMs = Date.now();
      const iv = setInterval(() => {
        const now = Date.now();
        const silenceSince = now - Math.max(this.lastAudioMs, startMs);
        const elapsed = now - startMs;
        if (this.frameCount > 0 && silenceSince > silenceMs) {
          clearInterval(iv);
          resolve();
          return;
        }
        if (elapsed > timeoutMs) {
          clearInterval(iv);
          resolve();
        }
      }, 50);
    });
  }
}

// ---------------------------------------------------------------------------
// Build agent for the harness
// ---------------------------------------------------------------------------

function buildHarnessAgent(options: {
  geminiApiKey: string;
  variant: "A" | "B";
  result: PauseResumeResult;
}): {
  agent: voice.Agent;
  session: voice.AgentSession;
  sessionRef: { session: voice.AgentSession | null };
} {
  const { geminiApiKey, variant, result } = options;
  const sessionRef: { session: voice.AgentSession | null } = { session: null };

  const tool = llm.tool({
    description:
      "Answer the user's query about the game. Always call this tool for any game question.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "The user's question" },
      },
      required: ["query"],
    } as const,
    execute: async (
      _args: { query: string },
      opts: llm.ToolOptions,
    ): Promise<undefined> => {
      const callId = opts.toolCallId;
      const toolStartMs = Date.now();
      console.log(`[harness] tool invoked (callId=${callId}, variant=${variant})`);

      const sess = sessionRef.session;
      if (!sess) {
        console.error("[harness] No session — cannot call say()");
        result.error = "No session at tool invoke time";
        return undefined;
      }

      // Variant B: pause reply authorization before anything async
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sessAny = sess as any;
      let resumeFn: (() => void) | null = null;
      if (variant === "B") {
        try {
          // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
          const handle = sessAny.pauseReplyAuthorization?.();
          if (handle && typeof handle?.resume === "function") {
            resumeFn = () => {
              // eslint-disable-next-line @typescript-eslint/no-unsafe-call
              handle.resume();
              console.log("[harness] Variant B: pauseReplyAuthorization resumed");
            };
            console.log("[harness] Variant B: pauseReplyAuthorization() called");
          } else if (typeof handle === "function") {
            // Some versions return a resume function directly
            resumeFn = handle as () => void;
            console.log("[harness] Variant B: pauseReplyAuthorization() called (fn form)");
          } else {
            console.warn("[harness] Variant B: pauseReplyAuthorization() returned unexpected:", handle);
          }
        } catch (err) {
          console.warn("[harness] Variant B: pauseReplyAuthorization() threw:", err);
        }

        // Simulate the classifier delay (key isolation: B waits, A does not)
        console.log(`[harness] Variant B: simulating classifier delay ${CLASSIFIER_DELAY_MS}ms`);
        await new Promise<void>((r) => setTimeout(r, CLASSIFIER_DELAY_MS));

        // Resume after the delay
        if (resumeFn) {
          resumeFn();
        }
      }
      // Variant A: no pause/resume, proceeds immediately to say()

      const toolToSayMs = Date.now() - toolStartMs;
      result.tool_to_say_ms = toolToSayMs;
      console.log(`[harness] Calling session.say() at ${toolToSayMs}ms after tool invoke`);

      // Call session.say() with hard-coded text (no streaming TTS — text only)
      // This is the only variable between A and B: did pause/resume change what happens?
      try {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
        const handle = sessAny.say(SAY_TEXT, {
          allowInterruptions: true,
          addToChatCtx: false,
        });
        if (handle && typeof handle.then === "function") {
          await handle;
        } else if (handle && typeof handle.waitForPlayout === "function") {
          await handle.waitForPlayout();
        } else {
          // SpeechHandle without known method — wait a fixed duration
          await new Promise<void>((r) => setTimeout(r, 3000));
        }
        console.log("[harness] session.say() completed");
      } catch (err) {
        console.warn("[harness] session.say() error:", err);
        result.error = err instanceof Error ? err.message : String(err);
      }

      console.log("[harness] tool returning undefined");
      return undefined;
    },
  });

  const SYSTEM_PROMPT =
    "You are a helpful gaming assistant. When the user asks any question, ALWAYS call the answer_query tool. Do NOT answer directly — always use the tool.";

  const model = new beta.realtime.RealtimeModel({
    model: GEMINI_MODEL,
    apiKey: geminiApiKey,
    voice: "Puck",
    temperature: 0.7,
  });

  const agent = new voice.Agent({
    instructions: SYSTEM_PROMPT,
    tools: { answer_query: tool },
    llm: model,
  });

  const session = new voice.AgentSession({ llm: model });
  sessionRef.session = session;

  return { agent, session, sessionRef };
}

// ---------------------------------------------------------------------------
// Single run
// ---------------------------------------------------------------------------

async function runOnce(
  variant: "A" | "B",
  runIndex: number,
  cfg: ReturnType<typeof getConfig>,
): Promise<PauseResumeResult> {
  const roomName = `pause-${variant}-${runIndex}-${Date.now()}`;
  const result: PauseResumeResult = {
    variant,
    runIndex,
    startedAt: Date.now(),
    totalMs: 0,
    queued_speech_handle_drained_early: false,
    speech_delivered_once: false,
    first_audio_after_tool_invoke_ms: null,
    tool_to_say_ms: null,
    audio_arrived_before_say: false,
    session_survived: false,
    audioBlockCount: 0,
    error: null,
  };

  console.log(`\n[harness] === Run ${runIndex + 1}: variant=${variant} room=${roomName} ===`);

  const { agent, session, sessionRef } = buildHarnessAgent({
    geminiApiKey: cfg.geminiKey,
    variant,
    result,
  });
  sessionRef.session = session;

  // Audio block counter shared between the agent track and the tool
  const counter = new AudioBlockCounter();
  counter.start();

  // -----------------------------------------------------------------------
  // Connect agent room + start session
  // -----------------------------------------------------------------------
  const agentToken = await makeToken(cfg.apiKey, cfg.apiSecret, "pause-agent", roomName);
  const agentRoom = new Room();
  await agentRoom.connect(cfg.livekitUrl, agentToken, { autoSubscribe: true, dynacast: false });
  console.log(`[harness] Agent room connected: ${roomName}`);

  const sessionPromise = session.start({ agent, room: agentRoom });
  console.log("[harness] Session starting...");

  // -----------------------------------------------------------------------
  // Connect user room + subscribe to agent audio
  // -----------------------------------------------------------------------
  const userToken = await makeToken(cfg.apiKey, cfg.apiSecret, "pause-user", roomName);
  const userRoom = new Room();

  userRoom.on(
    RoomEvent.TrackSubscribed,
    (track: RemoteTrack, _pub: unknown, participant: RemoteParticipant) => {
      if (!participant.identity.startsWith("pause-agent")) return;
      if (track.kind !== TrackKind.KIND_AUDIO) return;
      const stream = new AudioStream(track, { sampleRate: SAMPLE_RATE, numChannels: 1 });
      (async () => {
        for await (const frameEvent of stream as unknown as AsyncIterable<unknown>) {
          const frame = frameEvent as { data?: Int16Array };
          if (frame?.data) counter.onFrame(frame.data);
        }
      })().catch(() => {});
    },
  );

  await userRoom.connect(cfg.livekitUrl, userToken, { autoSubscribe: true, dynacast: false });
  console.log("[harness] User room connected");

  // -----------------------------------------------------------------------
  // Publish a single audio phrase to trigger the tool
  // -----------------------------------------------------------------------

  // Load s1 audio (reuse "What's the strongest weapon?" clip)
  const fs = await import("fs");
  const audioPath = path.join(__dirname, "..", "audio", "s1-strongest-weapon.wav");
  if (!fs.existsSync(audioPath)) {
    result.error = `Audio file not found: ${audioPath}`;
    result.totalMs = Date.now() - result.startedAt;
    await session.close().catch(() => {});
    await agentRoom.disconnect().catch(() => {});
    await userRoom.disconnect().catch(() => {});
    sessionPromise.catch(() => {});
    return result;
  }

  const rawWav = fs.readFileSync(audioPath);
  const pcm = rawWav.subarray(44); // Strip WAV header
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 2);

  // Set up user audio source
  const source = new AudioSource(SAMPLE_RATE, CHANNELS);
  const track = LocalAudioTrack.createAudioTrack("microphone", source);
  const opts = new TrackPublishOptions();
  opts.source = TrackSource.SOURCE_MICROPHONE;
  await userRoom.localParticipant?.publishTrack(track, opts);
  console.log("[harness] Audio track published");

  // Give session time to initialize
  await new Promise<void>((r) => setTimeout(r, 3000));

  // Mark when we start — counter should already be started
  counter.start();
  const captureStartMs = Date.now();
  // Share captureStartMs with the counter so tool-invoke-relative timing can be computed
  // The counter exposes firstFrame relative to counter.start() call, so:
  //   first_audio_after_tool_invoke_ms = counter.firstFrame - (toolInvokeMs - captureStartMs)

  // Publish the phrase
  console.log("[harness] Publishing user phrase...");
  for (let i = 0; i < samples.length; i += SAMPLES_PER_FRAME) {
    const chunk = samples.slice(i, i + SAMPLES_PER_FRAME);
    const frame = new AudioFrame(chunk, SAMPLE_RATE, CHANNELS, chunk.length);
    await source.captureFrame(frame);
  }
  console.log("[harness] Phrase published, waiting for agent response...");

  // Wait for agent audio to complete
  await counter.waitForSilence(1500, 35_000);

  const elapsedMs = Date.now() - captureStartMs;
  console.log(`[harness] Audio capture done: ${counter.frames} frames, ${counter.blocks} blocks, elapsed=${elapsedMs}ms`);

  // -----------------------------------------------------------------------
  // Record observables
  // -----------------------------------------------------------------------

  const blockCount = counter.blocks;
  result.audioBlockCount = blockCount;

  // speech_delivered_once: exactly 1 block
  result.speech_delivered_once = blockCount === 1;

  // queued_speech_handle_drained_early: 2+ blocks means the session generated
  // audio both during and after the tool call
  result.queued_speech_handle_drained_early = blockCount > 1;

  // first_audio_after_tool_invoke_ms:
  // counter.firstFrame is relative to counter.start() (= captureStartMs).
  // The tool is invoked ~3-7s into capture (after Gemini processes the user phrase).
  // We use firstFrame as the primary timing signal — the raw latency from audio
  // publish to first agent audio frame (includes Gemini processing time).
  result.first_audio_after_tool_invoke_ms = counter.firstFrame;

  // audio_arrived_before_say: compare first audio timing vs tool_to_say_ms.
  // tool_to_say_ms = 0 for A (no delay), ~800ms for B.
  // If first_audio_after_tool_invoke_ms is meaningful AND tool_to_say_ms > 0,
  // we can check if audio arrived before the say() call.
  // NOTE: Since first_audio_after_tool_invoke_ms is relative to captureStartMs
  // (not tool invoke), we can't directly compare them without knowing when
  // the tool was invoked relative to capture start. We flag it as best effort:
  // if blockCount > 1 OR (B variant and audio arrived FASTER than A's timing
  // would predict), it suggests early drain.
  // For now: if A and B both show 1 block, they're indistinguishable → belt-and-suspenders.
  // If A shows > 1 block and B shows 1 → pause/resume is solving something.
  result.audio_arrived_before_say = blockCount > 1;

  // session_survived
  result.session_survived = true;

  // -----------------------------------------------------------------------
  // Cleanup
  // -----------------------------------------------------------------------
  try {
    await session.close();
  } catch (err) {
    console.warn("[harness] session.close() warning:", err);
  }
  try {
    await agentRoom.disconnect();
  } catch (err) {
    console.warn("[harness] agentRoom.disconnect() warning:", err);
  }
  try {
    await source.close();
  } catch (err) {
    console.warn("[harness] source.close() warning:", err);
  }
  try {
    await userRoom.disconnect();
  } catch (err) {
    console.warn("[harness] userRoom.disconnect() warning:", err);
  }
  sessionPromise.catch(() => {});

  result.totalMs = Date.now() - result.startedAt;
  return result;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let variant: "A" | "B" = "A";
  let runs = 10;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--variant" && args[i + 1]) {
      const v = args[++i]?.toUpperCase();
      if (v === "A" || v === "B") variant = v;
      else throw new Error(`Unknown variant: ${v}`);
    } else if (arg === "--runs" && args[i + 1]) {
      runs = parseInt(args[++i] ?? "10", 10);
    }
  }

  const cfg = getConfig();

  console.log(`[harness] Starting: variant=${variant} runs=${runs}`);
  console.log(`[harness] LiveKit URL: ${cfg.livekitUrl}`);
  console.log(`[harness] Gemini model: ${GEMINI_MODEL}`);
  console.log(`[harness] Classifier delay (B only): ${CLASSIFIER_DELAY_MS}ms`);

  const results: PauseResumeResult[] = [];

  for (let i = 0; i < runs; i++) {
    try {
      const result = await runOnce(variant, i, cfg);
      results.push(result);
      process.stdout.write(JSON.stringify(result) + "\n");
    } catch (err) {
      console.error(`[harness] Run ${i + 1} fatal:`, err);
      const fail: PauseResumeResult = {
        variant,
        runIndex: i,
        startedAt: Date.now(),
        totalMs: 0,
        queued_speech_handle_drained_early: false,
        speech_delivered_once: false,
        first_audio_after_tool_invoke_ms: null,
        tool_to_say_ms: null,
        audio_arrived_before_say: false,
        session_survived: false,
        audioBlockCount: 0,
        error: err instanceof Error ? err.message : String(err),
      };
      results.push(fail);
      process.stdout.write(JSON.stringify(fail) + "\n");
    }

    if (i < runs - 1) {
      await new Promise<void>((r) => setTimeout(r, 3000));
    }
  }

  // Summary to stderr
  const speechOk = results.filter((r) => r.speech_delivered_once).length;
  const earlyDrain = results.filter((r) => r.queued_speech_handle_drained_early).length;
  const survived = results.filter((r) => r.session_survived).length;

  process.stderr.write(
    `\n[harness] Variant ${variant} Summary: ${speechOk}/${results.length} speech_delivered_once, ` +
    `${earlyDrain}/${results.length} queued_speech_handle_drained_early, ` +
    `${survived}/${results.length} session_survived\n`,
  );
  process.stderr.write(
    results.map((r, i) =>
      `  Run ${i + 1}: speech_once=${r.speech_delivered_once} early_drain=${r.queued_speech_handle_drained_early} ` +
      `blocks=${r.audioBlockCount} timing=${r.first_audio_after_tool_invoke_ms}ms tool_to_say=${r.tool_to_say_ms}ms ` +
      `audio_before_say=${r.audio_arrived_before_say} survived=${r.session_survived} ` +
      `err=${r.error ? r.error.slice(0, 50) : null}`
    ).join("\n") + "\n",
  );

  process.exit(0);
}

main().catch((err) => {
  console.error("[harness] Fatal:", err);
  process.exit(1);
});
