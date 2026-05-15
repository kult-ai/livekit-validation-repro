/**
 * variants.ts — variant type system and config resolver.
 *
 * Maps each variant name to a VariantConfig describing which code paths to use.
 *
 * Variant matrix:
 *   V0:      direct captureFrame  + private _chatCtx  + adapter-on   (baseline)
 *   V1:      session.say(audio)   + private _chatCtx  + adapter-on
 *   V2:      direct captureFrame  + updateChatCtx     + adapter-on
 *   V3:      session.say(audio)   + updateChatCtx     + adapter-on
 *   V3-clean: session.say(audio)  + updateChatCtx     + adapter-OFF
 */

export type Variant = "V0" | "V1" | "V2" | "V3" | "V3-clean";

export type TtsPath = "direct-captureFrame" | "session-say-audio";
export type ChatCtxPath = "private-addMessage" | "updateChatCtx";

export interface VariantConfig {
  /** Which TTS delivery path to use */
  ttsPath: TtsPath;
  /** Which chat-context injection path to use */
  chatCtxPath: ChatCtxPath;
  /** Whether to install the GeminiNonBlockingAdapter shim */
  adapterEnabled: boolean;
  /**
   * Whether to set toolBehavior: NON_BLOCKING + toolResponseScheduling: WHEN_IDLE
   * on the RealtimeModel (PR #1412 feature, V3-clean only).
   *
   * Enabled via file:./vendor/agents-js-1412/plugins/google (built from PR #1412 merge commit
   * 7ab3aee26fdc92c78c40a05f095939d84ffb5961). When true, Gemini speaks DURING the
   * tool execution (automatic willContinue: true), not waiting for the tool to return.
   */
  nonBlockingConfig: boolean;
}

const VARIANT_MATRIX: Record<Variant, VariantConfig> = {
  V0: {
    ttsPath: "direct-captureFrame",
    chatCtxPath: "private-addMessage",
    adapterEnabled: true,
    nonBlockingConfig: false,
  },
  V1: {
    ttsPath: "session-say-audio",
    chatCtxPath: "private-addMessage",
    adapterEnabled: true,
    nonBlockingConfig: false,
  },
  V2: {
    ttsPath: "direct-captureFrame",
    chatCtxPath: "updateChatCtx",
    adapterEnabled: true,
    nonBlockingConfig: false,
  },
  V3: {
    ttsPath: "session-say-audio",
    chatCtxPath: "updateChatCtx",
    adapterEnabled: true,
    nonBlockingConfig: false,
  },
  "V3-clean": {
    ttsPath: "session-say-audio",
    chatCtxPath: "updateChatCtx",
    adapterEnabled: false,
    nonBlockingConfig: true, // Use PR #1412 NON_BLOCKING — no adapter needed
  },
};

export function resolveVariant(variant: Variant): VariantConfig {
  const cfg = VARIANT_MATRIX[variant];
  if (!cfg) throw new Error(`Unknown variant: ${variant}`);
  return cfg;
}

/** Parse variant string from CLI or env var, with fallback to V0 */
export function parseVariant(raw: string | undefined): Variant {
  const known: Variant[] = ["V0", "V1", "V2", "V3", "V3-clean"];
  if (raw && (known as string[]).includes(raw)) return raw as Variant;
  if (raw) console.warn(`[variants] Unknown variant "${raw}" — defaulting to V0`);
  return "V0";
}
