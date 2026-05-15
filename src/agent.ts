/**
 * agent.ts — receptionist Agent + slow_lookup tool for the validation reproducer.
 *
 * The agent simulates the deferred-reply + record-assistant-turn flow under test.
 * The slow_lookup tool:
 *   1. Waits LOOKUP_DELAY_MS
 *   2. Streams the hard-coded answer via the variant's TTS path
 *   3. Injects the assistant turn into chatCtx via the variant's chat-ctx path
 *   4. Returns undefined (suppresses auto-reply)
 *
 * The agent's hard-coded answer always contains "Kusarigama" — required for
 * the S3 dependent-follow-up assertion.
 *
 * VariantConfig controls:
 *   - ttsPath: "direct-captureFrame" → speakDirect | "session-say-audio" → speakViaSay
 *   - chatCtxPath: "private-addMessage" → appendAssistantTurnPrivate |
 *                  "updateChatCtx" → appendAssistantTurnPublic
 *   - adapterEnabled: if true, installs ReproAdapter shim on the lkSession
 *   - nonBlockingConfig: if true, sets toolBehavior/toolResponseScheduling on
 *     the RealtimeModel (PR #1412 feature, V3-clean only)
 */

import { voice, llm } from "@livekit/agents";
import { beta } from "@livekit/agents-plugin-google";
// Behavior + FunctionResponseScheduling are re-exported from @google/genai via PR #1412
const { Behavior, FunctionResponseScheduling } = beta.realtime;

import { appendAssistantTurnPrivate, appendAssistantTurnPublic } from "./chat-ctx.js";
import { speakDirect, type DirectTTSOptions } from "./tts-direct.js";
import { speakViaSay } from "./tts-session-say.js";
import { installAdapter, type ReproAdapter } from "./adapter.js";
import type { RunResult } from "./observables.js";
import { recordAudioEmitted } from "./observables.js";
import type { VariantConfig } from "./variants.js";

export const ANSWER_TEXT =
  "The Kusarigama is the strongest weapon — its long reach lets you dominate space.";

export const GEMINI_MODEL = "gemini-2.5-flash-native-audio-preview-12-2025";

export interface DirectTTSConfig {
  apiKey: string;
  voiceId: string;
}

export interface BuildAgentOptions {
  geminiApiKey: string;
  ttsCfg: DirectTTSConfig;
  lookupDelayMs?: number;
  result: RunResult;
  variantConfig: VariantConfig;
  /**
   * When true, the chat-ctx injection step is skipped entirely (regardless of variant).
   * Used for the disabled-chat-ctx sanity baseline (Task 4 step 4).
   */
  disableChatCtx?: boolean;
}

/** Shared mutable state set by buildSession() so the tool can access the session */
interface SessionRef {
  session: voice.AgentSession | null;
  /** Cached lkSession reference (set after session.start() resolves the internal session) */
  lkSession: unknown | null;
  adapter: ReproAdapter | null;
  /**
   * Called by the scenario to abort an in-flight TTS stream (S2 interrupt).
   * Set by the tool closure each time speakDirect/speakViaSay starts.
   * Reset to null when TTS finishes.
   */
  abortCurrentTts: (() => void) | null;
}

export interface BuiltAgent {
  agent: voice.Agent;
  session: voice.AgentSession;
  sessionRef: SessionRef;
}

export function buildAgent(options: BuildAgentOptions): BuiltAgent {
  const {
    geminiApiKey,
    ttsCfg,
    lookupDelayMs = 4000,
    result,
    variantConfig,
    disableChatCtx = false,
  } = options;

  const sessionRef: SessionRef = { session: null, lkSession: null, adapter: null, abortCurrentTts: null };

  const ttsOptions: DirectTTSOptions = {
    apiKey: ttsCfg.apiKey,
    voiceId: ttsCfg.voiceId,
  };

  /**
   * slow_lookup: simulates the orchestrator pipeline.
   * Returns undefined to suppress the framework's auto-reply.
   * Delivers audio + chatCtx injection as side effects.
   */
  const slowLookupTool = llm.tool({
    description:
      "Look up information about weapons and gameplay. Always call this for game-related questions.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "The user's question",
        },
      },
      required: ["query"],
    } as const,
    execute: async (
      args: { query: string },
      opts: llm.ToolOptions,
    ): Promise<undefined> => {
      const callId = opts.toolCallId;
      console.log(`[agent] slow_lookup invoked (callId=${callId}, variant=${result.variant}, query="${args.query}")`);

      // Record the query for S3 chat-ctx assertion.
      // On turn 2 of S3, a context-aware Gemini will reference "Kusarigama" in the query.
      // We only store the most recent call (turn 2 overwrites turn 1 for S3).
      result.slowLookupQuery = args.query;

      // Register with adapter BEFORE any async work (so the filter is active
      // when the plugin sends its own tool_response after we return).
      if (sessionRef.adapter) {
        sessionRef.adapter.registerManagedCall(callId);
        // preparePendingGeneration prevents the self-interrupt cascade
        sessionRef.adapter.preparePendingGeneration(callId);
      }

      // Step 1: simulate pipeline delay
      await new Promise<void>((resolve) => setTimeout(resolve, lookupDelayMs));

      // Step 2: stream the answer via the variant's TTS path
      const session = sessionRef.session;
      if (!session) {
        console.error("[agent] No session available for TTS");
        return undefined;
      }

      // Create an AbortController for this TTS stream.
      // sessionRef.abortCurrentTts is set so the scenario (S2) can call it
      // from outside the tool closure to interrupt mid-stream.
      const ttsAbortController = new AbortController();
      sessionRef.abortCurrentTts = () => {
        console.log("[agent] TTS abort triggered by scenario");
        ttsAbortController.abort();
      };

      try {
        if (variantConfig.ttsPath === "session-say-audio") {
          // V1/V3/V3-clean: session.say(text, { audio: ReadableStream<AudioFrame> })
          const sayResult = await speakViaSay(ANSWER_TEXT, session, ttsOptions, ttsAbortController.signal);
          console.log(`[agent] TTS(session.say): ${sayResult.frameCount} frames, ${sayResult.durationMs}ms aborted=${sayResult.aborted}`);
          recordAudioEmitted(result, sayResult.frameCount, sayResult.durationMs);
        } else {
          // V0/V2: direct captureFrame path
          const directResult = await speakDirect(ANSWER_TEXT, session, ttsOptions, ttsAbortController.signal);
          console.log(`[agent] TTS(direct): ${directResult.frameCount} frames, ${directResult.durationMs}ms aborted=${directResult.aborted}`);
          recordAudioEmitted(result, directResult.frameCount, directResult.durationMs);
        }
      } finally {
        // Clear abort reference now that TTS is done (aborted or completed)
        sessionRef.abortCurrentTts = null;
      }

      // Step 3: inject assistant turn into chatCtx via the variant's path.
      // Skipped when disableChatCtx is set (sanity baseline mode).
      if (disableChatCtx) {
        console.log("[agent] disableChatCtx=true — skipping chatCtx injection (sanity baseline mode)");
      } else {
        const currentAgent = session.currentAgent;
        if (currentAgent) {
          if (variantConfig.chatCtxPath === "updateChatCtx") {
            // V2/V3/V3-clean: public updateChatCtx API
            await appendAssistantTurnPublic(currentAgent as voice.Agent, ANSWER_TEXT);
          } else {
            // V0/V1: private _chatCtx.addMessage workaround
            appendAssistantTurnPrivate(currentAgent as voice.Agent, ANSWER_TEXT);
          }
        } else {
          console.error("[agent] No currentAgent on session for chatCtx injection");
        }
      }

      console.log("[agent] slow_lookup done — returning undefined");
      return undefined;
    },
  });

  const SYSTEM_PROMPT = [
    "You are a helpful gaming assistant.",
    "When the user asks a question about weapons or gameplay, ALWAYS call the slow_lookup tool with the user's query.",
    "Do NOT answer directly — always use slow_lookup.",
    "After the tool call completes, do not say anything — the answer has already been spoken.",
  ].join(" ");

  // Build RealtimeModel constructor options.
  // V3-clean sets toolBehavior: NON_BLOCKING + toolResponseScheduling: WHEN_IDLE
  // via PR #1412 (git-ref install). For other variants these options are absent.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const modelOptions: Record<string, any> = {
    model: GEMINI_MODEL,
    apiKey: geminiApiKey,
    voice: "Puck",
    temperature: 0.7,
  };

  if (variantConfig.nonBlockingConfig) {
    // PR #1412 (file:./vendor/agents-js-1412/plugins/google) — built and wired via file: protocol.
    // toolBehavior: NON_BLOCKING causes Gemini to speak DURING the tool execution
    // (willContinue: true sent automatically), not wait for the tool to return.
    // toolResponseScheduling: WHEN_IDLE schedules the final tool response when Gemini is idle.
    modelOptions["toolBehavior"] = Behavior.NON_BLOCKING;
    modelOptions["toolResponseScheduling"] = FunctionResponseScheduling.WHEN_IDLE;
    console.log("[agent] V3-clean: NON_BLOCKING + WHEN_IDLE configured via PR #1412 source build");
  }

  const model = new beta.realtime.RealtimeModel(modelOptions);

  const agent = new voice.Agent({
    instructions: SYSTEM_PROMPT,
    tools: { slow_lookup: slowLookupTool },
    llm: model,
  });

  const session = new voice.AgentSession({
    llm: model,
  });

  // Give the tool closure access to the session
  sessionRef.session = session;

  // Install adapter after model+session are built.
  // The adapter needs the lkSession (plugin-internal), which is available
  // after session.start() resolves. We install it conditionally:
  // - If adapterEnabled: we'll set lkSession + adapter after start() in driver.ts
  // - The adapter.install() patches sendClientEvent, so it must be called before
  //   the plugin sends any tool_response (after session.start()).
  // We store the adapter reference so driver.ts can finalize the installation.
  if (variantConfig.adapterEnabled) {
    // Adapter is finalized in driver.ts once lkSession is available.
    // We set a sentinel so driver.ts knows to install.
    console.log(`[agent] Adapter enabled for ${result.variant} — will install post-session-start`);
  }

  return { agent, session, sessionRef };
}
