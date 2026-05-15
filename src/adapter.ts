/**
 * adapter.ts — minimal adapter shim for the reproducer.
 *
 * Implements three behaviors needed to keep the deferred-reply + direct-TTS
 * pattern working cleanly with the @livekit/agents plugin internals:
 *
 *   1. registerManagedCall + sendClientEvent filter — drops the plugin's
 *      duplicate tool_response for managed calls so Gemini doesn't see two
 *      responses for the same call ID.
 *
 *   2. pendingToolCallIds cleanup — when we drop the plugin's tool_response,
 *      its sendTask never runs so pendingToolCallIds is never cleared.
 *      We clear it manually to prevent mic-mute deadlock on the next turn.
 *
 *   3. preparePendingGeneration — sets pendingGenerationFut on the session so
 *      the next Gemini generation is marked userInitiated=true, preventing the
 *      self-interrupt cascade (startNewGeneration → handleInputSpeechStarted →
 *      interrupt() → activityStart → Gemini cancels its own response).
 *
 * What is NOT in this shim:
 *   - Declaration patch (updateTools hook to add behavior: NON_BLOCKING) —
 *     not needed; V3-clean uses the PR #1412 RealtimeModel constructor option.
 *   - Multi-phase streaming (sendStreamChunk/sendStreamClose) — the reproducer
 *     uses direct TTS or session.say, not multi-phase function responses.
 *
 * Toggled by VariantConfig.adapterEnabled. When false (V3-clean), nothing is
 * installed and the agent runs raw against PR #1412's NON_BLOCKING support.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySession = any;

export class ReproAdapter {
  /** The LiveKit RealtimeSession (plugin-internal) */
  private lkSession: AnySession;
  /** Call IDs whose plugin tool_response we are suppressing */
  private managedCalls = new Set<string>();
  private installed = false;

  constructor(lkSession: AnySession) {
    this.lkSession = lkSession;
  }

  /**
   * Register a call ID as managed BEFORE the plugin sends its own tool_response.
   * Call this immediately when the tool fires.
   */
  registerManagedCall(callId: string): void {
    this.managedCalls.add(callId);
    console.log(`[adapter] Registered managed call: ${callId}`);
  }

  /**
   * Install the sendClientEvent filter + pendingToolCallIds cleanup.
   * Must be called BEFORE session.start().
   */
  install(): void {
    if (this.installed) return;
    this.installed = true;

    try {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      const original = this.lkSession.sendClientEvent as (...args: unknown[]) => unknown;
      if (typeof original !== "function") {
        console.warn("[adapter] sendClientEvent not found on lkSession — filter not installed");
        return;
      }

      // eslint-disable-next-line @typescript-eslint/no-this-alias
      const self = this;
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
      this.lkSession.sendClientEvent = function (this: any, event: any) {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        if (event?.type === "tool_response" && event?.value?.functionResponses) {
          // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
          const frs = event.value.functionResponses as Array<Record<string, unknown>>;
          const filtered = frs.filter((fr: Record<string, unknown>) => {
            const id = fr["id"] as string | undefined;
            if (id && self.managedCalls.has(id) && !fr["scheduling"]) {
              console.log(`[adapter] Dropped plugin tool_response for managed call: ${id}`);
              // Plugin's sendTask is skipped — clean up pendingToolCallIds manually
              // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
              const pending = self.lkSession.pendingToolCallIds as Set<string> | undefined;
              if (pending?.has(id)) {
                pending.delete(id);
                console.log(`[adapter] Cleared pendingToolCallIds for: ${id}`);
              }
              return false;
            }
            return true;
          });
          if (filtered.length === 0) return;
          // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
          event.value.functionResponses = filtered;
        }
        return original.call(this, event);
      };

      console.log("[adapter] Installed sendClientEvent filter");
    } catch (err) {
      console.warn("[adapter] Failed to install filter:", err);
    }
  }

  /**
   * Set pendingGenerationFut on the plugin session so the next Gemini generation
   * is treated as user-initiated (skips handleInputSpeechStarted self-interrupt).
   * Call this before any action that triggers a Gemini generation.
   */
  preparePendingGeneration(callId: string): void {
    try {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      const existing = this.lkSession.pendingGenerationFut;
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      if (existing !== undefined && !existing.done) {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call
        existing.reject(new Error("Superseded"));
      }
      let resolveFn!: (value: unknown) => void;
      let rejectFn!: (error: Error) => void;
      const fut = {
        done: false,
        await: new Promise((resolve, reject) => {
          resolveFn = (v) => { fut.done = true; resolve(v); };
          rejectFn = (e) => { fut.done = true; reject(e); };
        }),
        resolve: resolveFn,
        reject: rejectFn,
      };
      fut.await.catch(() => {});
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      this.lkSession.pendingGenerationFut = fut;
      console.log(`[adapter] preparePendingGeneration for callId=${callId}`);
    } catch (err) {
      console.warn("[adapter] preparePendingGeneration failed:", err);
    }
  }
}

/**
 * Create and install the adapter shim on the given lkSession if enabled.
 * Returns the adapter (or null if disabled) for use in the tool callback.
 */
export function installAdapter(
  lkSession: unknown,
  enabled: boolean,
): ReproAdapter | null {
  if (!enabled) return null;
  const adapter = new ReproAdapter(lkSession as AnySession);
  adapter.install();
  return adapter;
}
