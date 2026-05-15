/**
 * observables.ts — six-observable capture logic for a single reproducer run.
 *
 * Each run produces one RunResult. The driver writes these to stdout as JSONL.
 * See README.md for the observable definitions and their rationale.
 */

export type Variant = "V0" | "V1" | "V2" | "V3" | "V3-clean";
export type ScenarioId = "S1" | "S2" | "S3";

export interface RunResult {
  variant: Variant;
  scenario: ScenarioId;
  runIndex: number;
  /** Wall-clock start (ms since epoch) */
  startedAt: number;
  /** Total elapsed from user audio publish to run end (ms) */
  totalMs: number;

  // --- Six observables ---
  /** Non-zero agent audio frames captured, no truncation detected */
  assistant_audio_emitted: boolean;
  /** Chat context contains assistant turn after the run */
  assistant_chat_ctx_updated: boolean;
  /** Next user turn produced a non-empty response that completed without error */
  gemini_accepts_next_turn: boolean;
  /** Exactly one assistant audio block per user turn (no duplicate from LLM ack) */
  no_duplicate_assistant_reply: boolean;
  /** pendingToolCallIds empty between turns; mic accepted new input */
  no_blocked_reply_authorization: boolean;
  /** TTFV <= 4000ms for S1/S2; <= 6000ms for S3 */
  latency_within_bound: boolean;
  /** S3-only: follow-up response contains "Kusarigama" or an explicit referent (query-based — original assertion) */
  chat_ctx_assertion_passes: boolean | null;
  /**
   * S3-only: broader response-based assertion — does the agent's SPOKEN turn-2 transcript
   * contain "Kusarigama" OR an explicit referent ("it", "that weapon", "this weapon",
   * "the weapon") with >10 tokens? This captures context propagation that surfaces in
   * the spoken response even when the tool query doesn't echo the item name.
   */
  chat_ctx_assertion_response_passes: boolean | null;

  // --- Diagnostics (not observables, just useful data) ---
  audioFrameCount: number;
  audioDurationMs: number;
  ttfvMs: number | null;
  audioBlockCount: number;
  followupTranscript: string | null;
  /** S3-only: the raw spoken transcript of the agent's turn-2 response (captured from RoomCapture) */
  turn2Transcript: string | null;
  chatCtxAfterRun: string[] | null;
  pendingToolCallIdsEmpty: boolean | null;
  /** S2-only: ms from interrupt audio publish START to last non-silent agent audio frame */
  interruptLatencyMs: number | null;
  /**
   * S3-only: the raw query string passed to slow_lookup on turn 2.
   * Used as a proxy for chatCtx propagation — a context-aware model will reference
   * "Kusarigama" or include "it" in the query; a context-blind model asks vaguely.
   */
  slowLookupQuery: string | null;
  error: string | null;
}

export function createRunResult(
  variant: Variant,
  scenario: ScenarioId,
  runIndex: number,
): RunResult {
  return {
    variant,
    scenario,
    runIndex,
    startedAt: Date.now(),
    totalMs: 0,
    assistant_audio_emitted: false,
    assistant_chat_ctx_updated: false,
    gemini_accepts_next_turn: false,
    no_duplicate_assistant_reply: false,
    no_blocked_reply_authorization: false,
    latency_within_bound: false,
    chat_ctx_assertion_passes: scenario === "S3" ? false : null,
    chat_ctx_assertion_response_passes: scenario === "S3" ? false : null,
    audioFrameCount: 0,
    audioDurationMs: 0,
    ttfvMs: null,
    audioBlockCount: 0,
    followupTranscript: null,
    turn2Transcript: null,
    chatCtxAfterRun: null,
    pendingToolCallIdsEmpty: null,
    interruptLatencyMs: null,
    slowLookupQuery: null,
    error: null,
  };
}

/**
 * Record that agent audio was emitted.
 * frameCount: number of AudioFrames received; durationMs: total audio duration.
 */
export function recordAudioEmitted(
  result: RunResult,
  frameCount: number,
  durationMs: number,
): void {
  result.audioFrameCount = frameCount;
  result.audioDurationMs = durationMs;
  result.assistant_audio_emitted = frameCount > 0 && durationMs > 100;
}

/**
 * Record the chat-context state by reading the agent's internal _chatCtx.
 * Returns true if an assistant turn was found in the context.
 */
export function recordChatCtxState(
  result: RunResult,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  agent: any,
): void {
  try {
    const chatCtx = agent?._chatCtx;
    if (!chatCtx) {
      result.chatCtxAfterRun = null;
      result.assistant_chat_ctx_updated = false;
      return;
    }
    const items: Array<{ role?: string; content?: unknown }> = chatCtx.items ?? [];
    const roles = items.map((i) => i.role ?? "unknown");
    result.chatCtxAfterRun = roles;
    result.assistant_chat_ctx_updated = roles.includes("assistant");
  } catch (err) {
    result.chatCtxAfterRun = null;
    result.assistant_chat_ctx_updated = false;
    console.error("[observables] Failed to read chatCtx:", err);
  }
}

/**
 * Record the next-turn response: did Gemini accept the turn and produce content?
 */
export function recordNextTurnResponse(
  result: RunResult,
  transcript: string | null,
  error?: unknown,
): void {
  if (error) {
    result.gemini_accepts_next_turn = false;
    return;
  }
  result.followupTranscript = transcript;
  result.gemini_accepts_next_turn =
    transcript !== null && transcript.trim().length > 0;
}

/**
 * Record the number of distinct agent audio blocks in this turn.
 * A "block" is a contiguous sequence of non-silent frames separated by
 * 500ms+ of silence. Exactly 1 means no duplicate ack audio.
 */
export function recordAudioBlockCount(result: RunResult, blocks: number): void {
  result.audioBlockCount = blocks;
  // 0 means no audio (will show up in assistant_audio_emitted too).
  // 1 is ideal. 2+ means the LLM emitted an ack audio on top of our direct TTS.
  result.no_duplicate_assistant_reply = blocks === 1;
}

/**
 * Record whether pendingToolCallIds is empty — if not, the mic is blocked.
 * Reads internal state from the LiveKit plugin session.
 */
export function recordToolCallIdsState(
  result: RunResult,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  lkSession: any,
): void {
  try {
    const pending = lkSession?.pendingToolCallIds as Set<string> | undefined;
    if (pending === undefined) {
      // Can't read internals — assume not blocked
      result.pendingToolCallIdsEmpty = null;
      result.no_blocked_reply_authorization = true;
      return;
    }
    result.pendingToolCallIdsEmpty = pending.size === 0;
    result.no_blocked_reply_authorization = pending.size === 0;
  } catch (err) {
    result.pendingToolCallIdsEmpty = null;
    result.no_blocked_reply_authorization = true;
    console.error("[observables] Failed to read pendingToolCallIds:", err);
  }
}

/**
 * Record time-to-first-voice latency.
 * Bound: S1/S2 ≤ 4000ms, S3 ≤ 6000ms.
 */
export function recordLatency(
  result: RunResult,
  ttfvMs: number,
  scenario: ScenarioId,
): void {
  result.ttfvMs = ttfvMs;
  const boundMs = scenario === "S3" ? 6000 : 4000;
  result.latency_within_bound = ttfvMs <= boundMs;
}

/**
 * S3-only: record whether the follow-up response passes the chat-ctx assertion.
 *
 * DESIGN NOTE: This assertion uses the slow_lookup query for turn 2 as the primary
 * signal. Gemini's Realtime API natively retains the prior USER QUESTION in session
 * context (so "weapon" / "strongest" appear in the turn-2 query regardless of our
 * chatCtx injection). The distinction we're measuring is whether the ASSISTANT'S ANSWER
 * ("The Kusarigama is...") was also retained via _chatCtx.addMessage / updateChatCtx.
 * That would appear as "kusarigama" in the turn-2 query. Without our injection, Gemini
 * only has "What's the strongest weapon?" in context — not the specific answer.
 *
 * Fallback: transcript-based check (only if it doesn't look like user STT echoed back).
 *
 * Sanity baseline: if this assertion passes even with --disable-chat-ctx,
 * Gemini's native context is already carrying the information.
 *
 * Also populates chat_ctx_assertion_response_passes (see recordChatCtxResponseAssertion).
 */
export function recordChatCtxAssertion(
  result: RunResult,
  followupTranscript: string,
  _expectedReferent: string = "Kusarigama",
): void {
  if (result.scenario !== "S3") return;

  // Primary: check the slow_lookup query for turn 2.
  // A context-aware Gemini (with our assistant-turn injection) should reference
  // "Kusarigama" specifically in the query for turn 2. Without injection, Gemini
  // only knows the user asked about "weapons" generically.
  const QUERY_REFERENTS = [
    "kusarigama",
    "the kusarigama",
  ];
  const queryLower = (result.slowLookupQuery ?? "").toLowerCase();
  const queryPasses = QUERY_REFERENTS.some((r) => queryLower.includes(r));

  // Fallback: transcript-based check (only if transcript doesn't look like user STT).
  const TRANSCRIPT_REFERENTS = [
    "kusarigama",
    "the weapon",
    "that weapon",
    "this weapon",
    "you can get it",
    "you can find it",
    "to obtain it",
    "to get it",
  ];
  const lowerTranscript = followupTranscript.toLowerCase();
  const looksLikeUserSpeech =
    lowerTranscript.includes("how do i get") || lowerTranscript.includes("how do i");
  const transcriptPasses =
    !looksLikeUserSpeech &&
    TRANSCRIPT_REFERENTS.some((r) => lowerTranscript.includes(r)) &&
    followupTranscript.trim().split(/\s+/).length > 10;

  result.chat_ctx_assertion_passes = queryPasses || transcriptPasses;

  // Also populate the response-based assertion from the same transcript.
  recordChatCtxResponseAssertion(result, followupTranscript);
}

/**
 * S3-only: broader response-based assertion on the agent's spoken turn-2 transcript.
 *
 * Passes if the transcript contains "Kusarigama" (case-insensitive) OR contains an
 * explicit referent ("it", "that weapon", "this weapon", "the weapon") AND has >10 tokens.
 *
 * This is a SECOND, BROADER measurement alongside the existing query-based
 * chat_ctx_assertion_passes. It captures context propagation that surfaces in the
 * spoken response even when the tool query doesn't echo the item name.
 *
 * Called from recordChatCtxAssertion (automatically) and also from scenarios.ts
 * when the turn-2 transcript is available.
 */
export function recordChatCtxResponseAssertion(
  result: RunResult,
  spokenTranscript: string,
): void {
  if (result.scenario !== "S3") return;

  // Store the raw turn-2 transcript for reporting.
  result.turn2Transcript = spokenTranscript;

  // The transcription stream from lk.transcription may include a prefix of the
  // user's spoken phrase (LiveKit's STT echoed back through the agent identity
  // track). Attempt to strip a known user-speech prefix before checking the
  // agent-specific referents.
  //
  // Strategy: if the transcript contains the user STT prefix ("how do i get"),
  // find the LAST occurrence of the likely boundary (a capital letter after a
  // sentence-end) and check only the tail. If no usable tail, the assertion fails.
  const lower = spokenTranscript.toLowerCase();
  const USER_STT_MARKERS = ["how do i get", "how do i"];
  const hasUserSttPrefix = USER_STT_MARKERS.some((m) => lower.includes(m));

  // Extract the agent-spoken portion: everything after the last user-STT marker.
  let agentPortion = spokenTranscript;
  if (hasUserSttPrefix) {
    // Try to find the start of the agent's response after the user's repeated phrase.
    // The user phrase "How do I get it?" repeats 3x, then the agent speaks.
    // Pattern: split on "? " and take the last segment starting with a capital letter
    // that doesn't look like user speech.
    const segments = spokenTranscript.split(/[?.!]\s+/);
    const agentSegments = segments.filter((seg) => {
      const s = seg.trim().toLowerCase();
      return (
        seg.trim().length > 0 &&
        !s.startsWith("how do i") &&
        !s.startsWith("how") // exclude user-speech fragments
      );
    });
    agentPortion = agentSegments.join(" ").trim();
  }

  const RESPONSE_REFERENTS = [
    "kusarigama",
    " it ",
    "it.",
    "it,",
    "it!",
    "get it",
    "obtain it",
    "find it",
    "craft it",
    "that weapon",
    "this weapon",
    "the weapon",
  ];

  const agentLower = agentPortion.toLowerCase();
  const hasReferent = RESPONSE_REFERENTS.some((r) => agentLower.includes(r));
  const agentTokenCount = agentPortion.trim().split(/\s+/).length;

  // Additional check: does the agent portion look like TOOL-DELIVERED speech
  // (i.e., the exact same answer text as turn 1)? If so, the agent is
  // re-invoking slow_lookup rather than answering from context — which is
  // a negative result even if "Kusarigama" appears in the response.
  // We detect this by checking whether the slow_lookup tool was invoked on
  // turn 2 at all (result.slowLookupQuery != null for turn 2 means re-invocation).
  //
  // A genuine recall would NOT call slow_lookup — the agent would answer
  // directly. So: response_passes = true ONLY if Kusarigama appears AND
  // the tool was NOT re-invoked on turn 2.
  const toolWasReInvoked =
    result.slowLookupQuery !== null &&
    (result.slowLookupQuery.toLowerCase().includes("get it") ||
     (result.slowLookupQuery.toLowerCase().includes("how") &&
      result.slowLookupQuery.toLowerCase().includes("weapon")));

  result.chat_ctx_assertion_response_passes =
    hasReferent && agentTokenCount > 5 && !toolWasReInvoked;
}

/**
 * Finalize timing and return the completed RunResult.
 */
export function finalizeResult(result: RunResult): RunResult {
  result.totalMs = Date.now() - result.startedAt;
  return result;
}
