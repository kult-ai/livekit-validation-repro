# livekit-validation-repro

A standalone reproducer for testing a deferred-reply + record-assistant-turn flow against `@livekit/agents` and Gemini Live. Built to support a design discussion with LiveKit's engineering team.

---

## What this is

Many real-time voice agents need to do work before answering. The pattern:

1. User asks a question.
2. The agent's tool handler fires — it takes a few seconds to fetch or compute the answer.
3. The tool handler streams audio from an external TTS provider (e.g. ElevenLabs) directly into the LiveKit room.
4. The agent then needs to record the spoken turn back into the chat context so subsequent inferences can reference what was said.
5. Tool handler returns `undefined` to suppress the framework's auto-reply (the audio was already played).

The question this reproducer was built to answer: do the public APIs `session.say(audio)`, `Agent.updateChatCtx()`, and PR #1412's `NON_BLOCKING` + `willContinue` cover this pattern cleanly — or does it require a new framework primitive?

---

## What was tested

**Five variants**, each representing a different combination of TTS delivery path and chat-context injection path:

| Variant | TTS delivery | Chat-ctx path | Adapter shim |
|---------|-------------|---------------|--------------|
| V0 | direct `captureFrame` on `session.output.audio` | private `_chatCtx.addMessage` | on |
| V1 | `session.say(audio: ReadableStream<AudioFrame>)` | private `_chatCtx.addMessage` | on |
| V2 | direct `captureFrame` on `session.output.audio` | `Agent.updateChatCtx()` | on |
| V3 | `session.say(audio: ReadableStream<AudioFrame>)` | `Agent.updateChatCtx()` | on |
| V3-clean | `session.say(audio: ReadableStream<AudioFrame>)` | `Agent.updateChatCtx()` | **off** |

V0 is the baseline: it uses the workaround approach (private API + adapter). V3-clean is the target: public APIs only, no adapter shim, using PR #1412's `toolBehavior: NON_BLOCKING`.

The "adapter shim" (`src/adapter.ts`) patches `sendClientEvent` on the plugin's internal session object to suppress duplicate tool responses, clears `pendingToolCallIds`, and sets `pendingGenerationFut` to prevent a self-interrupt cascade. Variants V0–V3 use it; V3-clean tests whether PR #1412 makes it unnecessary.

**Three scenarios**, each exercising a different aspect of the flow:

| Scenario | User turn 1 | User turn 2 | What it tests |
|----------|-------------|-------------|---------------|
| S1 | "What's the strongest weapon?" | "Tell me more" | Basic: defer reply, record turn, generic follow-up |
| S2 | "What's the strongest weapon?" | "Wait, stop" (barge-in after 1.5s) | Interrupt mid-TTS, no deadlock |
| S3 | "What's the strongest weapon?" | "How do I get it?" | Dependent follow-up: requires recall of the prior answer |

**Six observables** captured per run:

| Observable | What it measures |
|------------|-----------------|
| `assistant_audio_emitted` | Non-zero agent audio frames received; duration > 100ms |
| `assistant_chat_ctx_updated` | Chat context contains an assistant-role turn after the run |
| `gemini_accepts_next_turn` | Follow-up turn produced a non-empty response |
| `no_duplicate_assistant_reply` | Exactly one audio block per turn (no spurious ack audio) |
| `no_blocked_reply_authorization` | `pendingToolCallIds` is empty between turns (mic not muted) |
| `latency_within_bound` | TTFV from user speech <= 4000ms (S1/S2) or 6000ms (S3) |
| `chat_ctx_assertion_passes` | S3 only: follow-up response references "Kusarigama" or a valid referent |

The S3 `chat_ctx_assertion_passes` observable is the load-bearing one: it verifies whether the injected assistant turn actually surfaces in Gemini's next inference, enabling the agent to answer "How do I get it?" without re-invoking the tool.

A separate `pause-resume-harness.ts` tests a distinct timing question: does `session.pauseReplyAuthorization()` solve a different problem from the `undefined → replyRequired=false` mechanism, or are they belt-and-suspenders?

A separate `interrupt-test.ts` tests three approaches to stopping an in-flight `session.say(audio)` stream: AbortController on the upstream fetch, `session.interrupt()`, and `speechHandle.interrupt()`.

---

## Setup

### Prerequisites

- Node.js 20+
- pnpm (`npm install -g pnpm` if not installed)
- A LiveKit server — local (`livekit-server --dev`) or LiveKit Cloud
- A Gemini Developer API key (Google AI Studio)
- An ElevenLabs API key

### Install steps

**1. Build @livekit/agents-plugin-google from PR #1412 source**

```bash
bash scripts/install-pr-1412.sh
```

This clones `livekit/agents-js`, checks out commit `7ab3aee26fdc92c78c40a05f095939d84ffb5961`, builds the google plugin, and places it at `./vendor/agents-js-1412/plugins/google`. Takes ~2–3 minutes.

**Why is this needed?** `@livekit/agents-plugin-google@1.4.0` was published on 2026-05-07. PR #1412 (which adds `toolBehavior: NON_BLOCKING` and `toolResponseScheduling: WHEN_IDLE`) merged one day later. At the time this was written, no npm release included these features. If a later version ships with PR #1412, replace `scripts/install-pr-1412.sh` with a plain `pnpm add @livekit/agents-plugin-google@<version>` and remove the `file:` reference from `package.json`. Check the [agents-js releases](https://github.com/livekit/agents-js/releases) to see if a version after `1.4.0` is available.

**2. Create your .env file**

```bash
cp .env.example .env
```

Fill in:
```
LIVEKIT_URL=ws://localhost:7880      # or your LiveKit Cloud URL
LIVEKIT_API_KEY=devkey               # your LiveKit API key
LIVEKIT_API_SECRET=secret            # your LiveKit API secret
GEMINI_API_KEY=<your-gemini-key>
ELEVENLABS_API_KEY=<your-elevenlabs-key>
ELEVENLABS_VOICE_ID=hpp4J3VqNfWAUOO0d1Us   # optional, this is the default
```

**3. Install dependencies**

```bash
pnpm install
```

**4. Generate audio clips (run once)**

The scenarios use pre-recorded WAV clips as synthetic user speech. Generate them with ElevenLabs (the same voice used for agent responses, for consistency):

```bash
pnpm exec tsx src/gen-audio.ts
```

This writes four files to `audio/`:
- `s1-strongest-weapon.wav` — "What's the strongest weapon?"
- `s1-tell-me-more.wav` — "Tell me more"
- `s2-wait-stop.wav` — "Wait, stop" (barge-in clip)
- `s3-how-do-i-get-it.wav` — "How do I get it?"

---

## Running

### Main driver (variant × scenario matrix)

```bash
# Basic: one run, V0, S1
pnpm exec tsx src/driver.ts --variant V0 --scenario S1 --runs 1

# Full: 10 runs, V3-clean, S3 (the most informative cell)
pnpm exec tsx src/driver.ts --variant V3-clean --scenario S3 --runs 10

# Sanity baseline: disable chat-ctx injection to verify the assertion is sensitive
pnpm exec tsx src/driver.ts --variant V0 --scenario S3 --disable-chat-ctx --runs 5
```

Arguments:
- `--variant <V0|V1|V2|V3|V3-clean>` — which variant to run (default: V0)
- `--scenario <S1|S2|S3>` — which scenario to run (default: S1)
- `--runs <n>` — number of runs (default: 1)
- `--disable-chat-ctx` — skip chat-ctx injection entirely (sanity baseline mode)

### Pause/resume harness

```bash
pnpm exec tsx src/pause-resume-harness.ts --variant A --runs 10
pnpm exec tsx src/pause-resume-harness.ts --variant B --runs 10
```

Variant A: no `pauseReplyAuthorization()`. Variant B: call `pauseReplyAuthorization()` + wait 800ms + `resume()`.

### Interrupt harness

```bash
pnpm exec tsx src/interrupt-test.ts --approach A --runs 3
pnpm exec tsx src/interrupt-test.ts --approach B --runs 3
pnpm exec tsx src/interrupt-test.ts --approach C --runs 3
```

Approach A: AbortController on the ElevenLabs fetch. B: `session.interrupt()`. C: `speechHandle.interrupt()`.

---

## Output format

All harnesses write structured JSONL to stdout — one JSON object per run. Diagnostic logs go to stderr.

Example output from `src/driver.ts` (S1 run):

```json
{
  "variant": "V0",
  "scenario": "S1",
  "runIndex": 0,
  "startedAt": 1747345200000,
  "totalMs": 18432,
  "assistant_audio_emitted": true,
  "assistant_chat_ctx_updated": true,
  "gemini_accepts_next_turn": true,
  "no_duplicate_assistant_reply": true,
  "no_blocked_reply_authorization": true,
  "latency_within_bound": false,
  "chat_ctx_assertion_passes": null,
  "chat_ctx_assertion_response_passes": null,
  "audioFrameCount": 312,
  "audioDurationMs": 6240,
  "ttfvMs": 6843,
  "audioBlockCount": 1,
  "followupTranscript": "The Kusarigama is indeed a formidable weapon...",
  "turn2Transcript": null,
  "chatCtxAfterRun": ["user", "assistant"],
  "pendingToolCallIdsEmpty": true,
  "interruptLatencyMs": null,
  "slowLookupQuery": null,
  "error": null
}
```

**Note on `latency_within_bound`:** this observable is 0/10 across all variants in the recorded results. The `LOOKUP_DELAY_MS=4000` simulates an external fetch, which guarantees TTFV > 4s (the S1/S2 bound). The observable measures the wrong thing for this experiment — latency is dominated by the simulated delay, not by framework behavior. Set `LOOKUP_DELAY_MS=0` if you want to measure framework-level latency in isolation.

---

## Headline findings

All results are in the `results/` directory (see below).

**1. Public APIs work mechanically.** `session.say(audio: ReadableStream<AudioFrame>)` and `Agent.updateChatCtx()` both exist in `@livekit/agents@1.4.0` and behave as documented. Across all five variants on S1 and S3: audio plays (10/10), chat context records (10/10), next turn fires (10/10), no deadlocks.

**2. `session.say()` handles streaming `ReadableStream<AudioFrame>`.** Frames from an ElevenLabs PCM stream are accepted and played correctly. The `text` argument is required even when `audio` is provided; it serves as the chat-context transcript. Pass `addToChatCtx: false` if you are injecting the assistant turn separately (otherwise the turn is double-inserted).

**3. `session.interrupt()` and `speechHandle.interrupt()` both stop in-flight audio cleanly.** Median interrupt latency from interrupt call to last agent audio frame: ~74ms across approaches B and C. AbortController on the upstream fetch (approach A) stops new frames from being enqueued but does not cancel frames already buffered by the framework — effectively a no-op for already-buffered streams once the ReadableStream has been handed to `session.say()`.

**4. V3-clean shows ~10–40% duplicate-reply rate on S2 (barge-in).** On the mid-stream barge-in scenario, V3-clean (adapter-off + PR #1412 NON_BLOCKING) shows `no_duplicate_assistant_reply = 6/10`. In comparison, V3 (adapter-on) shows 10/10. The adapter's `preparePendingGeneration` is doing load-bearing work here: it prevents Gemini's auto-reply from racing with the direct TTS during the interrupt window. Without it, Gemini's barge-in processing sometimes triggers a second audio block. This is the main open question for the LiveKit team: should `preparePendingGeneration` behavior be a formal framework primitive?

**5. S3 `chat_ctx_assertion_passes` is 0/10 across all variants**, including V0 (the baseline using private `_chatCtx.addMessage`). Both `_chatCtx.addMessage` and `Agent.updateChatCtx()` inject assistant turns into the chat context data structure — the framework routes the update to Gemini's WebSocket via `{ type: 'content', value: { turns: [...] } }`. Gemini does not appear to retain the injected assistant answer as part of its session-level context for the next inference. The follow-up consistently shows Gemini re-invoking `slow_lookup` rather than answering from context. The sanity baseline (with `--disable-chat-ctx`) also shows 0/10, and an H2 check with `turnComplete: true` destabilizes the session rather than fixing it. This is consistent with the S3 result being a genuine Gemini Live behavior: `sendClientContent` with `type: 'content'` and `turnComplete: false` for an assistant-role turn doesn't persist as a recall-able prior turn in the realtime session.

**6. `pauseReplyAuthorization` solves a distinct timing problem.** In the A/B harness: variant A (no pause) delivers audio cleanly 10/10. Variant B (pause + 800ms delay + resume) shows 0/10 — `session.say()` after `resume()` arrives too late and no audio block is dispatched. They address different timing windows and must be documented together, or subsumed into a higher-level API (`deferReply: true` or similar).

---

## Results

The `results/` directory contains representative JSONL samples from the original runs. Each file is named by stage and variant/scenario for traceability.

| File | What it represents |
|------|--------------------|
| `stage1-baseline-V0-S1.jsonl` | V0/S1, N=10 — noise-floor baseline |
| `stage3-V3-clean-S2.jsonl` | V3-clean/S2, N=10 — the barge-in cell with NON_BLOCKING |
| `sanity-V2-S3-disabled.jsonl` | V2/S3 with --disable-chat-ctx, N=5 — sanity baseline |
| `stage4-pauseresume-A.jsonl` | Pause/resume harness, variant A, N=10 |
| `stage4-pauseresume-B.jsonl` | Pause/resume harness, variant B, N=10 |
| `interrupt-A.jsonl` | Interrupt harness, approach A (AbortController) |
| `interrupt-B.jsonl` | Interrupt harness, approach B (session.interrupt) |
| `interrupt-C.jsonl` | Interrupt harness, approach C (speechHandle.interrupt) |

---

## Architecture notes

The reproducer runs two simultaneous LiveKit connections in the same Node process:

1. **Agent connection** (`repro-agent` identity) — connects to the room, starts `AgentSession`, runs the `slow_lookup` tool.
2. **User connection** (`repro-user` identity) — connects to the same room, publishes pre-recorded audio clips, captures agent audio frames and transcriptions.

No `@livekit/agents` worker dispatch is used — the agent connects directly to the room via `session.start({ agent, room })`. This avoids needing a running LiveKit worker process and prevents interference with other agents in the same LiveKit deployment.

The `slow_lookup` tool simulates a deferred-reply pipeline: it waits `LOOKUP_DELAY_MS` (default 4s), streams ElevenLabs audio, injects the assistant turn, then returns `undefined`. Returning `undefined` from a tool suppresses the framework's auto-reply (`replyRequired=false` on the tool response). The hard-coded answer text always contains "Kusarigama" — required for the S3 chat-context assertion.

---

## License

MIT. Copyright (c) 2026 Kult.
