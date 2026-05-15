/**
 * interrupt-test.ts — In-framework barge-in for session.say(audio).
 *
 * Tests the claim that consumers own the abort path via AbortController on the
 * upstream fetch, and that SpeechHandle.interrupt() / session.interrupt() also
 * stop an in-flight session.say(audio) stream mid-delivery.
 *
 * Three approaches tested (N=3 each):
 *   Approach A — AbortController on the ElevenLabs fetch (our existing S2 mechanism):
 *     - Start session.say(audio) with a streaming ElevenLabs ReadableStream<AudioFrame>
 *     - After 1500ms, call ttsAbortController.abort() to stop the upstream fetch
 *     - Measure ms from abort signal to last agent audio frame
 *
 *   Approach B — session.interrupt():
 *     - Start session.say(audio) the same way
 *     - After 1500ms, call session.interrupt()
 *     - Measure ms from interrupt call to last agent audio frame
 *
 *   Approach C — speechHandle.interrupt():
 *     - Start session.say(audio), capture the returned SpeechHandle
 *     - After 1500ms, call speechHandle.interrupt()
 *     - Measure ms from interrupt call to last agent audio frame
 *
 * Per run, records:
 *   - approach: "A" | "B" | "C"
 *   - audio_stopped: did agent audio actually stop within 3s of the interrupt call?
 *   - latency_ms: ms from interrupt call to last agent audio frame (null if no audio)
 *   - frames_before_interrupt: how many frames received before interrupt
 *   - frames_after_interrupt: how many frames received after interrupt (ideally 0 for clean stop)
 *   - error: any caught error
 *
 * Usage:
 *   pnpm exec tsx src/interrupt-test.ts --approach A --runs 3 > results/interrupt-A.jsonl
 *   pnpm exec tsx src/interrupt-test.ts --approach B --runs 3 > results/interrupt-B.jsonl
 *   pnpm exec tsx src/interrupt-test.ts --approach C --runs 3 > results/interrupt-C.jsonl
 */

import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import { config as dotenvConfig } from "dotenv";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.join(__dirname, "..", ".env");
dotenvConfig({ path: envPath });
const envLocalPath = path.join(__dirname, "..", ".env.local");
dotenvConfig({ path: envLocalPath, override: true });

import { initializeLogger } from "@livekit/agents";
import { voice, llm } from "@livekit/agents";
import { beta } from "@livekit/agents-plugin-google";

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

initializeLogger({ pretty: true, level: "warn" });

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type InterruptApproach = "A" | "B" | "C";

export interface InterruptResult {
  approach: InterruptApproach;
  runIndex: number;
  startedAt: number;
  totalMs: number;
  /** Did agent audio actually stop within 3s of the interrupt call? */
  audio_stopped: boolean;
  /** ms from interrupt call to last observed agent audio frame (null if no pre-interrupt audio) */
  latency_ms: number | null;
  /** Number of audio frames received before the interrupt call */
  frames_before_interrupt: number;
  /** Number of audio frames received after the interrupt call */
  frames_after_interrupt: number;
  /** Did we confirm a SpeechHandle was returned by session.say()? */
  speech_handle_obtained: boolean;
  /** Did session.interrupt() / speechHandle.interrupt() exist and get called? */
  interrupt_method_exists: boolean;
  /** Signatures we found at runtime */
  runtime_method_signatures: string[];
  error: string | null;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const GEMINI_MODEL =
  (process.env["GEMINI_MODEL"] as string | undefined) ??
  "gemini-2.5-flash-native-audio-preview-12-2025";

const SAMPLE_RATE = 24000;
const CHANNELS = 1;
const FRAME_DURATION_MS = 20;
const SAMPLES_PER_FRAME = (SAMPLE_RATE * FRAME_DURATION_MS) / 1000;
const BYTES_PER_SAMPLE = 2;
const BYTES_PER_FRAME = SAMPLES_PER_FRAME * BYTES_PER_SAMPLE;
const OUTPUT_SAMPLE_RATE = 24000;
const SILENCE_THRESHOLD_AMPLITUDE = 200;
const BARGE_IN_DELAY_MS = 1500; // Wait 1500ms into speech before interrupting
const POST_INTERRUPT_WINDOW_MS = 3000; // Measure for 3s after interrupt call

const ANSWER_TEXT =
  "The Kusarigama is a powerful weapon with long reach, excellent for controlling space during combat. To obtain it, you need to progress through the second region and defeat the sub-boss that carries it.";

// ---------------------------------------------------------------------------
// Helpers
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
    elevenLabsKey: requireEnv("ELEVENLABS_API_KEY"),
    voiceId: process.env["ELEVENLABS_VOICE_ID"] ?? "hpp4J3VqNfWAUOO0d1Us",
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

/**
 * Build a ReadableStream<AudioFrame> from ElevenLabs, with an AbortController
 * so we can cut it short. Returns { audioStream, abort, awaitFetch }.
 */
function buildElevenLabsStream(
  text: string,
  apiKey: string,
  voiceId: string,
): {
  audioStream: ReadableStream<AudioFrame>;
  abort: () => void;
  awaitFetch: () => Promise<void>;
} {
  const ac = new AbortController();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ctrl: { value: ReadableStreamDefaultController<any> | null } = { value: null };
  let fetchDone = false;
  // eslint-disable-next-line prefer-const
  let fetchResolve: { fn: (() => void) | null } = { fn: null };
  const fetchDonePromise = new Promise<void>((res) => { fetchResolve.fn = res; });

  const audioStream = new ReadableStream<AudioFrame>({
    start(controller) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ctrl.value = controller as ReadableStreamDefaultController<any>;
    },
    cancel() {
      ac.abort();
    },
  });

  // Fire-and-forget fetch
  (async () => {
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
          model_id: "eleven_flash_v2_5",
          voice_settings: { stability: 0.30, similarity_boost: 0.85, speed: 1.10 },
        }),
        signal: ac.signal,
      });
    } catch (_err) {
      ctrl.value?.close();
      fetchDone = true;
      fetchResolve.fn?.();
      return;
    }

    if (!resp.ok) {
      ctrl.value?.close();
      fetchDone = true;
      fetchResolve.fn?.();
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
        }

        if (ac.signal.aborted) break;
      }
    } catch (_err) {
      // swallow
    } finally {
      ctrl.value?.close();
      fetchDone = true;
      fetchResolve.fn?.();
    }
  })().catch(() => {});

  return {
    audioStream,
    abort: () => ac.abort(),
    awaitFetch: () => {
      if (fetchDone) return Promise.resolve();
      return fetchDonePromise.then(() => {});
    },
  };
}

// ---------------------------------------------------------------------------
// Per-run test
// ---------------------------------------------------------------------------

async function runOnce(
  approach: InterruptApproach,
  runIndex: number,
  cfg: ReturnType<typeof getConfig>,
): Promise<InterruptResult> {
  const roomName = `interrupt-${approach}-${runIndex}-${Date.now()}`;
  const result: InterruptResult = {
    approach,
    runIndex,
    startedAt: Date.now(),
    totalMs: 0,
    audio_stopped: false,
    latency_ms: null,
    frames_before_interrupt: 0,
    frames_after_interrupt: 0,
    speech_handle_obtained: false,
    interrupt_method_exists: false,
    runtime_method_signatures: [],
    error: null,
  };

  console.log(`\n[interrupt] === Run ${runIndex + 1}: approach=${approach} room=${roomName} ===`);

  // -----------------------------------------------------------------------
  // Build agent with slow_lookup tool that speaks via session.say(audio)
  // -----------------------------------------------------------------------

  // Mutable state for cross-closure coordination
  const state: {
    session: voice.AgentSession | null;
    speechHandle: unknown | null;
    ttsAbort: (() => void) | null;
    ttsStartedMs: number | null;
  } = {
    session: null,
    speechHandle: null,
    ttsAbort: null,
    ttsStartedMs: null,
  };

  const slowLookupTool = llm.tool({
    description:
      "Look up information about weapons and gameplay. Always call this for game-related questions.",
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
      console.log(`[interrupt] slow_lookup invoked (callId=${opts.toolCallId})`);

      const sess = state.session;
      if (!sess) {
        result.error = "No session at tool invoke time";
        return undefined;
      }

      // Build ElevenLabs stream
      const { audioStream, abort, awaitFetch } = buildElevenLabsStream(
        ANSWER_TEXT,
        cfg.elevenLabsKey,
        cfg.voiceId,
      );
      state.ttsAbort = abort;
      state.ttsStartedMs = Date.now();

      // Probe runtime method signatures
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sessAny = sess as any;
      const sigs: string[] = [];

      // session.interrupt
      if (typeof sessAny.interrupt === "function") {
        sigs.push("session.interrupt(options?: {force?: boolean}): Future<void>");
      }
      // session.say return value
      // (check below after calling say)

      // Call session.say(audio) — capture the SpeechHandle
      console.log("[interrupt] Calling session.say(audio)...");
      let speechHandle: unknown = null;
      try {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
        speechHandle = sessAny.say(ANSWER_TEXT, {
          audio: audioStream,
          allowInterruptions: true,
          addToChatCtx: false,
        });
        state.speechHandle = speechHandle;

        // Probe SpeechHandle methods
        if (speechHandle && typeof speechHandle === "object") {
          result.speech_handle_obtained = true;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const sh = speechHandle as any;
          if (typeof sh.interrupt === "function") {
            sigs.push("speechHandle.interrupt(force?: boolean): SpeechHandle");
          }
          if (typeof sh.waitForPlayout === "function") {
            sigs.push("speechHandle.waitForPlayout(): Promise<void>");
          }
          if (typeof sh.interrupted === "boolean" || typeof sh.interrupted !== "undefined") {
            sigs.push(`speechHandle.interrupted (property, value=${sh.interrupted})`);
          }
          if (typeof sh.done === "function") {
            sigs.push("speechHandle.done(): boolean");
          }
          if (typeof sh.allowInterruptions !== "undefined") {
            sigs.push(`speechHandle.allowInterruptions (settable property)`);
          }
        }
        result.runtime_method_signatures = sigs;
      } catch (err) {
        result.error = `session.say() failed: ${err instanceof Error ? err.message : String(err)}`;
        state.ttsAbort?.();
        await awaitFetch().catch(() => {});
        return undefined;
      }

      // Wait for fetch to finish (or abort)
      await awaitFetch().catch(() => {});
      console.log("[interrupt] session.say(audio) completed / aborted");
      return undefined;
    },
  });

  const SYSTEM_PROMPT = [
    "You are a helpful gaming assistant.",
    "When the user asks a question about weapons or gameplay, ALWAYS call the slow_lookup tool with the user's query.",
    "Do NOT answer directly — always use slow_lookup.",
    "After the tool call completes, do not say anything — the answer has already been spoken.",
  ].join(" ");

  const model = new beta.realtime.RealtimeModel({
    model: GEMINI_MODEL,
    apiKey: cfg.geminiKey,
    voice: "Puck",
    temperature: 0.7,
  });

  const agent = new voice.Agent({
    instructions: SYSTEM_PROMPT,
    tools: { slow_lookup: slowLookupTool },
    llm: model,
  });

  const session = new voice.AgentSession({ llm: model });
  state.session = session;

  // -----------------------------------------------------------------------
  // Connect agent room + start session
  // -----------------------------------------------------------------------
  const agentToken = await makeToken(cfg.apiKey, cfg.apiSecret, "interrupt-agent", roomName);
  const agentRoom = new Room();
  await agentRoom.connect(cfg.livekitUrl, agentToken, { autoSubscribe: true, dynacast: false });
  console.log(`[interrupt] Agent room connected: ${roomName}`);

  const sessionPromise = session.start({ agent, room: agentRoom });

  // -----------------------------------------------------------------------
  // Connect user room + audio capture
  // -----------------------------------------------------------------------
  const userToken = await makeToken(cfg.apiKey, cfg.apiSecret, "interrupt-user", roomName);
  const userRoom = new Room();

  // Per-frame counters, split at interrupt boundary
  let framesBeforeInterrupt = 0;
  let framesAfterInterrupt = 0;
  let lastAudioMs = 0;
  let interruptCalledMs: number | null = null;
  let firstFrameMs: number | null = null;
  const captureStartMs = { value: 0 };

  userRoom.on(
    RoomEvent.TrackSubscribed,
    (track: RemoteTrack, _pub: unknown, participant: RemoteParticipant) => {
      if (!participant.identity.startsWith("interrupt-agent")) return;
      if (track.kind !== TrackKind.KIND_AUDIO) return;

      const stream = new AudioStream(track, { sampleRate: SAMPLE_RATE, numChannels: 1 });
      (async () => {
        for await (const frameEvent of stream as unknown as AsyncIterable<unknown>) {
          const frame = frameEvent as { data?: Int16Array };
          const data = frame?.data;
          if (!data || data.length === 0) continue;

          let sumSq = 0;
          for (let i = 0; i < data.length; i++) {
            const s = data[i] ?? 0;
            sumSq += s * s;
          }
          const rms = Math.sqrt(sumSq / data.length);
          if (rms < SILENCE_THRESHOLD_AMPLITUDE) continue;

          const now = Date.now();
          lastAudioMs = now;
          if (firstFrameMs === null && captureStartMs.value > 0) {
            firstFrameMs = now - captureStartMs.value;
          }

          if (interruptCalledMs === null) {
            framesBeforeInterrupt++;
          } else {
            framesAfterInterrupt++;
          }
        }
      })().catch(() => {});
    },
  );

  await userRoom.connect(cfg.livekitUrl, userToken, { autoSubscribe: true, dynacast: false });
  console.log("[interrupt] User room connected");

  // -----------------------------------------------------------------------
  // Publish user phrase to trigger tool
  // -----------------------------------------------------------------------
  const audioFilePath = path.join(__dirname, "..", "audio", "s1-strongest-weapon.wav");
  if (!fs.existsSync(audioFilePath)) {
    result.error = `Audio file not found: ${audioFilePath}`;
    await cleanup(session, agentRoom, userRoom, null, sessionPromise);
    result.totalMs = Date.now() - result.startedAt;
    return result;
  }

  const rawWav = fs.readFileSync(audioFilePath);
  const pcm = rawWav.subarray(44);
  const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 2);

  const source = new AudioSource(SAMPLE_RATE, CHANNELS);
  const track = LocalAudioTrack.createAudioTrack("microphone", source);
  const publishOpts = new TrackPublishOptions();
  publishOpts.source = TrackSource.SOURCE_MICROPHONE;
  await userRoom.localParticipant?.publishTrack(track, publishOpts);

  // Wait for session init
  await new Promise<void>((r) => setTimeout(r, 3000));

  captureStartMs.value = Date.now();
  console.log("[interrupt] Publishing user phrase...");
  for (let i = 0; i < samples.length; i += SAMPLES_PER_FRAME) {
    const chunk = samples.slice(i, i + SAMPLES_PER_FRAME);
    const frame = new AudioFrame(chunk, SAMPLE_RATE, CHANNELS, chunk.length);
    await source.captureFrame(frame);
  }
  console.log("[interrupt] User phrase published — waiting for agent audio to start...");

  // Wait for first agent audio frame (up to 30s)
  const firstFrameDeadline = Date.now() + 30_000;
  while (firstFrameMs === null && Date.now() < firstFrameDeadline) {
    await new Promise<void>((r) => setTimeout(r, 50));
  }

  if (firstFrameMs === null) {
    result.error = "Timed out waiting for agent audio to start";
    await cleanup(session, agentRoom, userRoom, source, sessionPromise);
    result.totalMs = Date.now() - result.startedAt;
    return result;
  }

  console.log(`[interrupt] First agent audio frame at ${firstFrameMs}ms — waiting ${BARGE_IN_DELAY_MS}ms before interrupt`);

  // Wait 1500ms after first frame before calling interrupt
  await new Promise<void>((r) => setTimeout(r, BARGE_IN_DELAY_MS));

  // -----------------------------------------------------------------------
  // Apply the interrupt (approach-specific)
  // -----------------------------------------------------------------------
  interruptCalledMs = Date.now();
  const audioAtInterrupt = lastAudioMs;

  console.log(`[interrupt] Calling interrupt (approach=${approach}) at ${Date.now() - captureStartMs.value}ms`);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sessAny = session as any;

  try {
    if (approach === "A") {
      // AbortController on ElevenLabs fetch (our existing mechanism)
      result.interrupt_method_exists = typeof state.ttsAbort === "function";
      if (state.ttsAbort) {
        state.ttsAbort();
        console.log("[interrupt] Approach A: AbortController.abort() called on ElevenLabs fetch");
      } else {
        result.error = "No ttsAbort available — tool may not have started yet";
      }
    } else if (approach === "B") {
      // session.interrupt()
      result.interrupt_method_exists = typeof sessAny.interrupt === "function";
      if (typeof sessAny.interrupt === "function") {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
        const fut = sessAny.interrupt({ force: false });
        console.log("[interrupt] Approach B: session.interrupt({force: false}) called");
        if (fut && typeof fut.then === "function") {
          await Promise.race([fut, new Promise<void>((r) => setTimeout(r, 2000))]);
        }
      } else {
        result.error = "session.interrupt() does not exist";
      }
    } else if (approach === "C") {
      // speechHandle.interrupt()
      const sh = state.speechHandle;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      result.interrupt_method_exists = sh !== null && typeof (sh as any).interrupt === "function";
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (sh !== null && typeof (sh as any).interrupt === "function") {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
        (sh as any).interrupt(false);
        console.log("[interrupt] Approach C: speechHandle.interrupt(false) called");
      } else {
        result.error = "speechHandle.interrupt() does not exist or no handle available";
      }
    }
  } catch (err) {
    console.warn(`[interrupt] Approach ${approach} interrupt call threw:`, err);
    result.error = err instanceof Error ? err.message : String(err);
  }

  // -----------------------------------------------------------------------
  // Measure: did audio stop within POST_INTERRUPT_WINDOW_MS?
  // -----------------------------------------------------------------------
  await new Promise<void>((r) => setTimeout(r, POST_INTERRUPT_WINDOW_MS));

  const framesAfterWindow = framesAfterInterrupt;
  const audioStoppedWithin3s = framesAfterWindow < 10; // <10 frames = effectively stopped
  const latency = lastAudioMs > audioAtInterrupt
    ? lastAudioMs - interruptCalledMs
    : 0;

  result.frames_before_interrupt = framesBeforeInterrupt;
  result.frames_after_interrupt = framesAfterWindow;
  result.audio_stopped = audioStoppedWithin3s;
  result.latency_ms = latency;

  console.log(
    `[interrupt] Approach ${approach} result: ` +
    `before=${framesBeforeInterrupt} after=${framesAfterWindow} ` +
    `stopped=${audioStoppedWithin3s} latency=${latency}ms`,
  );

  // -----------------------------------------------------------------------
  // Cleanup
  // -----------------------------------------------------------------------
  await cleanup(session, agentRoom, userRoom, source, sessionPromise);

  result.totalMs = Date.now() - result.startedAt;
  return result;
}

async function cleanup(
  session: voice.AgentSession,
  agentRoom: Room,
  userRoom: Room,
  source: AudioSource | null,
  sessionPromise: Promise<void>,
): Promise<void> {
  try { await session.close(); } catch (_) {}
  try { await agentRoom.disconnect(); } catch (_) {}
  if (source) try { await source.close(); } catch (_) {}
  try { await userRoom.disconnect(); } catch (_) {}
  sessionPromise.catch(() => {});
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let approach: InterruptApproach = "A";
  let runs = 3;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--approach" && args[i + 1]) {
      const v = args[++i]?.toUpperCase();
      if (v === "A" || v === "B" || v === "C") approach = v as InterruptApproach;
      else throw new Error(`Unknown approach: ${v}. Use A, B, or C.`);
    } else if (arg === "--runs" && args[i + 1]) {
      runs = parseInt(args[++i] ?? "3", 10);
    }
  }

  const cfg = getConfig();
  console.log(`[interrupt] Starting: approach=${approach} runs=${runs}`);
  console.log(`[interrupt] LiveKit URL: ${cfg.livekitUrl}`);
  console.log(`[interrupt] Gemini model: ${GEMINI_MODEL}`);
  console.log(`[interrupt] Barge-in delay: ${BARGE_IN_DELAY_MS}ms`);
  console.log(`[interrupt] Post-interrupt window: ${POST_INTERRUPT_WINDOW_MS}ms`);

  // Probe .d.ts-level signatures before running (static check via runtime reflection)
  const sigReport: string[] = [];
  try {
    const tmpModel = new beta.realtime.RealtimeModel({
      model: GEMINI_MODEL,
      apiKey: cfg.geminiKey,
      voice: "Puck",
    });
    const tmpSession = new voice.AgentSession({ llm: tmpModel });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const s = tmpSession as any;
    sigReport.push(`session.interrupt exists: ${typeof s.interrupt === "function"}`);
    sigReport.push(`session.say exists: ${typeof s.say === "function"}`);
    sigReport.push(`session.pauseReplyAuthorization exists: ${typeof s.pauseReplyAuthorization === "function"}`);
  } catch (err) {
    sigReport.push(`pre-run probe failed: ${err}`);
  }
  process.stderr.write("[interrupt] Pre-run signature probe:\n");
  sigReport.forEach((s) => process.stderr.write(`  ${s}\n`));

  const results: InterruptResult[] = [];

  for (let i = 0; i < runs; i++) {
    try {
      const result = await runOnce(approach, i, cfg);
      results.push(result);
      process.stdout.write(JSON.stringify(result) + "\n");
    } catch (err) {
      console.error(`[interrupt] Run ${i + 1} fatal:`, err);
      const fail: InterruptResult = {
        approach,
        runIndex: i,
        startedAt: Date.now(),
        totalMs: 0,
        audio_stopped: false,
        latency_ms: null,
        frames_before_interrupt: 0,
        frames_after_interrupt: 0,
        speech_handle_obtained: false,
        interrupt_method_exists: false,
        runtime_method_signatures: [],
        error: err instanceof Error ? err.message : String(err),
      };
      results.push(fail);
      process.stdout.write(JSON.stringify(fail) + "\n");
    }

    if (i < runs - 1) {
      await new Promise<void>((r) => setTimeout(r, 3000));
    }
  }

  // Summary
  const stopped = results.filter((r) => r.audio_stopped).length;
  const methodExists = results.filter((r) => r.interrupt_method_exists).length;
  const avgLatency =
    results
      .filter((r) => r.latency_ms !== null)
      .reduce((sum, r) => sum + (r.latency_ms ?? 0), 0) /
    Math.max(results.filter((r) => r.latency_ms !== null).length, 1);

  process.stderr.write(
    `\n[interrupt] Approach ${approach} Summary: ` +
    `${stopped}/${results.length} audio_stopped, ` +
    `${methodExists}/${results.length} interrupt_method_exists, ` +
    `avg_latency=${avgLatency.toFixed(0)}ms\n`,
  );
  process.stderr.write(
    results
      .map(
        (r, i) =>
          `  Run ${i + 1}: stopped=${r.audio_stopped} latency=${r.latency_ms}ms ` +
          `before=${r.frames_before_interrupt} after=${r.frames_after_interrupt} ` +
          `handle=${r.speech_handle_obtained} method_exists=${r.interrupt_method_exists} ` +
          `err=${r.error ? r.error.slice(0, 60) : null}\n` +
          (r.runtime_method_signatures.length > 0
            ? `       sigs: ${r.runtime_method_signatures.join(", ")}\n`
            : ""),
      )
      .join("") + "\n",
  );

  if (approach === "A" && results[0]?.runtime_method_signatures?.length === 0) {
    // Print signatures from any run that had them
    const sigsRun = results.find((r) => r.runtime_method_signatures.length > 0);
    if (sigsRun) {
      process.stderr.write(
        `[interrupt] Runtime signatures found:\n  ${sigsRun.runtime_method_signatures.join("\n  ")}\n`,
      );
    }
  }

  process.exit(0);
}

main().catch((err) => {
  console.error("[interrupt] Fatal:", err);
  process.exit(1);
});
