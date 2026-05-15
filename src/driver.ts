/**
 * driver.ts — CLI entry point for the validation reproducer.
 *
 * Architecture:
 *   1. Connect an agent Room (as "repro-agent") + start AgentSession.
 *   2. Concurrently connect a synthetic user Room (as "repro-user").
 *   3. Run the scenario (publish user audio, capture agent responses, record observables).
 *   4. Emit structured JSONL to stdout — one RunResult per line.
 *
 * Usage:
 *   pnpm exec tsx src/driver.ts --variant V0 --scenario S1 --runs 1
 *   pnpm exec tsx src/driver.ts --variant V3-clean --scenario S1 --runs 1
 *
 * Variants:
 *   V0:       direct TTS + private _chatCtx + adapter-on  (baseline)
 *   V1:       session.say(audio) + private _chatCtx + adapter-on
 *   V2:       direct TTS + updateChatCtx + adapter-on
 *   V3:       session.say(audio) + updateChatCtx + adapter-on
 *   V3-clean: session.say(audio) + updateChatCtx + adapter-OFF
 *
 * Env vars loaded from .env (repo root). Copy .env.example to .env and fill in keys.
 */

import * as path from "path";
import { fileURLToPath } from "url";
import { config as dotenvConfig } from "dotenv";

// Load .env from the repo root (one level above src/).
// .env.local provides per-run overrides (e.g. LIVEKIT_URL=ws://localhost:7880).
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.join(__dirname, "..", ".env");
dotenvConfig({ path: envPath });
// .env.local overrides .env (override: true forces re-assignment even if var already set)
const envLocalPath = path.join(__dirname, "..", ".env.local");
dotenvConfig({ path: envLocalPath, override: true });

import { initializeLogger } from "@livekit/agents";
import {
  Room,
} from "@livekit/rtc-node";
import { AccessToken } from "livekit-server-sdk";

// Initialize logger before any @livekit/agents objects are instantiated.
// Must be called at module load time — RealtimeModel constructor reads it.
initializeLogger({ pretty: true, level: "warn" });

import {
  createRunResult,
  finalizeResult,
  type Variant,
  type ScenarioId,
  type RunResult,
} from "./observables.js";
import { buildAgent } from "./agent.js";
import { runS1, runS2, runS3 } from "./scenarios.js";
import { resolveVariant, parseVariant } from "./variants.js";
import { installAdapter } from "./adapter.js";

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

function parseArgs(): { variant: Variant; scenario: ScenarioId; runs: number; disableChatCtx: boolean } {
  const args = process.argv.slice(2);
  let variantRaw: string | undefined;
  let scenario: ScenarioId = "S1";
  let runs = 1;
  let disableChatCtx = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--variant" && args[i + 1]) {
      variantRaw = args[++i];
    } else if (arg === "--scenario" && args[i + 1]) {
      scenario = args[++i] as ScenarioId;
    } else if (arg === "--runs" && args[i + 1]) {
      runs = parseInt(args[++i] ?? "1", 10);
    } else if (arg === "--disable-chat-ctx") {
      disableChatCtx = true;
    }
  }

  const variant = parseVariant(variantRaw ?? process.env["VARIANT"]);
  return { variant, scenario, runs, disableChatCtx };
}

// ---------------------------------------------------------------------------
// Environment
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
    lookupDelayMs: parseInt(process.env["LOOKUP_DELAY_MS"] ?? "4000", 10),
  };
}

// ---------------------------------------------------------------------------
// Token helpers
// ---------------------------------------------------------------------------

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
// Adapter installation helper
// ---------------------------------------------------------------------------

/**
 * Extract the lkSession from the voice.AgentSession and install the adapter.
 *
 * The path to the plugin's RealtimeSession (which has sendClientEvent,
 * pendingToolCallIds, pendingGenerationFut) is:
 *   AgentSession.activity.realtimeSession
 *
 * `activity` is an AgentActivity instance set during session.start(). We wait
 * a bit after start() before calling this so the activity is initialized.
 */
function tryInstallAdapter(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  session: any,
  variantConfig: ReturnType<typeof resolveVariant>,
  sessionRef: { lkSession: unknown | null; adapter: import("./adapter.js").ReproAdapter | null },
): void {
  if (!variantConfig.adapterEnabled) return;

  // Navigate: session.activity.realtimeSession → the plugin's RealtimeSession
  // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
  const activity = session.activity;
  // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
  const lkSession = activity?.realtimeSession ?? null;

  if (!lkSession) {
    // Activity may not be initialized yet — log a warning, adapter stays disabled
    console.warn("[driver] session.activity.realtimeSession not available — adapter-on behavior disabled for this run (activity not yet started?)");
    return;
  }

  sessionRef.lkSession = lkSession;
  const adapter = installAdapter(lkSession, true);
  sessionRef.adapter = adapter;
  console.log("[driver] Adapter installed on session.activity.realtimeSession");
}

// ---------------------------------------------------------------------------
// Single run
// ---------------------------------------------------------------------------

async function runOnce(
  variant: Variant,
  scenario: ScenarioId,
  runIndex: number,
  cfg: ReturnType<typeof getConfig>,
  disableChatCtx = false,
): Promise<RunResult> {
  const roomName = `repro-${variant.replace("-", "")}-${scenario}-${runIndex}-${Date.now()}`;
  const result = createRunResult(variant, scenario, runIndex);
  const variantConfig = resolveVariant(variant);

  console.log(`\n[driver] === Run ${runIndex + 1}: variant=${variant} scenario=${scenario} room=${roomName} disableChatCtx=${disableChatCtx} ===`);
  console.log(`[driver] Config: tts=${variantConfig.ttsPath} chatCtx=${variantConfig.chatCtxPath} adapter=${variantConfig.adapterEnabled} nonBlocking=${variantConfig.nonBlockingConfig}`);

  // ------------------------------------------------------------------
  // Step 1: Build the agent + session
  // ------------------------------------------------------------------
  const { agent, session, sessionRef } = buildAgent({
    geminiApiKey: cfg.geminiKey,
    ttsCfg: { apiKey: cfg.elevenLabsKey, voiceId: cfg.voiceId },
    lookupDelayMs: cfg.lookupDelayMs,
    result,
    variantConfig,
    disableChatCtx,
  });

  // ------------------------------------------------------------------
  // Step 2: Connect agent Room and start the session
  // ------------------------------------------------------------------
  const agentToken = await makeToken(cfg.apiKey, cfg.apiSecret, "repro-agent", roomName);
  const agentRoom = new Room();
  await agentRoom.connect(cfg.livekitUrl, agentToken, {
    autoSubscribe: true,
    dynacast: false,
  });
  console.log(`[driver] Agent room connected: ${roomName}`);

  // Start the session with the agent room
  const sessionPromise = session.start({ agent, room: agentRoom });
  console.log("[driver] Session starting...");

  // Wait for session.activity to become available (set by session.start() during init).
  // We poll for up to 8 seconds before giving up.
  for (let attempts = 0; attempts < 16; attempts++) {
    await new Promise<void>((r) => setTimeout(r, 500));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if ((session as any).activity?.realtimeSession) break;
  }

  // Install adapter now that session.start() has initialized the activity.
  // The adapter patches sendClientEvent on the lkSession — must be done before
  // any tool calls, but after the session object is initialized.
  tryInstallAdapter(session, variantConfig, sessionRef);

  // ------------------------------------------------------------------
  // Step 3: Run the scenario (synthetic user)
  // ------------------------------------------------------------------

  // Shared config for all scenarios
  const scenarioConfig = {
    livekitUrl: cfg.livekitUrl,
    apiKey: cfg.apiKey,
    apiSecret: cfg.apiSecret,
    roomName,
    result,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    getLkSession: () => sessionRef.lkSession ?? (session as any).activity?.realtimeSession ?? null,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    getCurrentAgent: () => session.currentAgent,
    // S2: allow the scenario to abort the in-flight TTS from outside the tool closure
    getAbortCurrentTts: () => sessionRef.abortCurrentTts,
  };

  try {
    if (scenario === "S1") {
      await runS1(scenarioConfig);
    } else if (scenario === "S2") {
      await runS2(scenarioConfig);
    } else if (scenario === "S3") {
      await runS3(scenarioConfig);
    } else {
      console.warn(`[driver] Unknown scenario: ${scenario}`);
    }
  } finally {
    // Close session + disconnect agent room
    try {
      await session.close();
    } catch (err) {
      console.warn("[driver] Session close warning:", err);
    }
    try {
      await agentRoom.disconnect();
    } catch (err) {
      console.warn("[driver] Agent room disconnect warning:", err);
    }
    // Resolve session promise (it may have already settled)
    sessionPromise.catch(() => {});
  }

  finalizeResult(result);
  return result;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const { variant, scenario, runs, disableChatCtx } = parseArgs();
  const cfg = getConfig();
  const variantConfig = resolveVariant(variant);

  console.log(`[driver] Starting: variant=${variant} scenario=${scenario} runs=${runs} disableChatCtx=${disableChatCtx}`);
  console.log(`[driver] LiveKit URL: ${cfg.livekitUrl}`);
  console.log(`[driver] Gemini model: ${process.env["GEMINI_MODEL"] ?? "gemini-2.5-flash-native-audio-preview-12-2025"}`);
  console.log(`[driver] VariantConfig: tts=${variantConfig.ttsPath} chatCtx=${variantConfig.chatCtxPath} adapter=${variantConfig.adapterEnabled} nonBlocking=${variantConfig.nonBlockingConfig}`);
  if (disableChatCtx) {
    console.log(`[driver] *** SANITY BASELINE MODE: chat-ctx injection disabled ***`);
  }

  const results: RunResult[] = [];

  for (let i = 0; i < runs; i++) {
    try {
      const result = await runOnce(variant, scenario, i, cfg, disableChatCtx);
      results.push(result);
      process.stdout.write(JSON.stringify(result) + "\n");
    } catch (err) {
      console.error(`[driver] Run ${i + 1} failed:`, err);
      const failResult = createRunResult(variant, scenario, i);
      failResult.error = err instanceof Error ? err.message : String(err);
      finalizeResult(failResult);
      results.push(failResult);
      process.stdout.write(JSON.stringify(failResult) + "\n");
    }

    // Brief gap between runs to allow LiveKit cleanup
    if (i < runs - 1) {
      await new Promise<void>((r) => setTimeout(r, 3000));
    }
  }

  // Summary to stderr (doesn't pollute JSONL stdout)
  const allSix = results.filter(
    (r) =>
      r.assistant_audio_emitted &&
      r.assistant_chat_ctx_updated &&
      r.gemini_accepts_next_turn &&
      r.no_duplicate_assistant_reply &&
      r.no_blocked_reply_authorization &&
      r.latency_within_bound,
  );

  process.stderr.write(
    `\n[driver] Summary: ${allSix.length}/${results.length} runs all-6-true\n`,
  );
  process.stderr.write(
    `[driver] Observables:\n` +
    results.map((r, i) => {
      const base =
        `  Run ${i + 1}: audio=${r.assistant_audio_emitted} chatCtx=${r.assistant_chat_ctx_updated} ` +
        `nextTurn=${r.gemini_accepts_next_turn} noDup=${r.no_duplicate_assistant_reply} ` +
        `noBlocked=${r.no_blocked_reply_authorization} latency=${r.latency_within_bound} ` +
        `(ttfv=${r.ttfvMs}ms)`;
      const extras: string[] = [];
      if (r.scenario === "S2" && r.interruptLatencyMs !== null) {
        extras.push(`interruptLatency=${r.interruptLatencyMs}ms`);
      }
      if (r.scenario === "S3") {
        extras.push(`chatCtxAssertion(query)=${r.chat_ctx_assertion_passes}`);
        extras.push(`chatCtxAssertion(response)=${r.chat_ctx_assertion_response_passes}`);
        if (r.turn2Transcript) {
          extras.push(`turn2="${r.turn2Transcript.substring(0, 80)}${r.turn2Transcript.length > 80 ? "..." : ""}"`);
        }
      }
      return extras.length > 0 ? `${base} [${extras.join(", ")}]` : base;
    }).join("\n") + "\n",
  );

  process.exit(0);
}

main().catch((err) => {
  console.error("[driver] Fatal:", err);
  process.exit(1);
});
