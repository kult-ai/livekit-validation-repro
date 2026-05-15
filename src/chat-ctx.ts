/**
 * chat-ctx.ts — chat context injection paths.
 *
 * V0/V1 path: private _chatCtx.addMessage workaround.
 * V2/V3/V3-clean path: Agent.updateChatCtx() public API.
 *
 * The driver picks the implementation based on the variant config.
 */

import type { voice } from "@livekit/agents";

/** V0/V1 path — reaches into private _chatCtx on the current agent */
export function appendAssistantTurnPrivate(
  agent: voice.Agent,
  content: string,
): boolean {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const chatCtx = (agent as any)._chatCtx;
    if (!chatCtx || typeof chatCtx.addMessage !== "function") {
      console.error("[chat-ctx] _chatCtx.addMessage not available on agent — observable will be false");
      return false;
    }
    chatCtx.addMessage({ role: "assistant", content });
    console.log("[chat-ctx] Appended assistant turn via _chatCtx.addMessage");
    return true;
  } catch (err) {
    // Don't throw — let the run continue so we can report the observable as false
    console.error("[chat-ctx] Failed to append via _chatCtx:", err);
    return false;
  }
}

/**
 * V2/V3/V3-clean path — uses the public Agent.updateChatCtx() API.
 *
 * Signature from api-surface doc (agents@1.4.0):
 *   agent.updateChatCtx(chatCtx: ChatContext): Promise<void>
 *
 * Pattern:
 *   const ctx = agent.chatCtx.copy();
 *   ctx.addMessage({ role: 'assistant', content });
 *   await agent.updateChatCtx(ctx);
 *
 * NOTE: addToChatCtx: false must be set on session.say() when using this path
 * to avoid double-insertion of the assistant turn.
 */
export async function appendAssistantTurnPublic(
  agent: voice.Agent,
  content: string,
): Promise<boolean> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const agentAny = agent as any;
    if (typeof agentAny.updateChatCtx !== "function") {
      console.error("[chat-ctx] updateChatCtx not available on agent — falling back to private path");
      return appendAssistantTurnPrivate(agent, content);
    }
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
    const ctx = agentAny.chatCtx?.copy?.();
    if (!ctx) {
      console.error("[chat-ctx] chatCtx.copy() returned null — falling back to private path");
      return appendAssistantTurnPrivate(agent, content);
    }
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
    ctx.addMessage({ role: "assistant", content });
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
    await agentAny.updateChatCtx(ctx);
    console.log("[chat-ctx] Appended assistant turn via updateChatCtx");
    return true;
  } catch (err) {
    console.error("[chat-ctx] Failed to append via updateChatCtx:", err);
    return false;
  }
}
