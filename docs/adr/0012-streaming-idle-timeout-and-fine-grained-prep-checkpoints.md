# 0012. Streaming idle timeout and fine-grained prep checkpoints

Prep calls stream SSE from reasoning models at roughly 50–70 tokens per second. Extraction output is often larger than its input, because every anchor quotes source text. A fixed total timer (120 s, later a hard-coded 300 s) killed 31 of 68 live prep calls, most of them while tokens were still arriving. A timeout was never retried. It also discarded earlier chunks of the same chapter, which were held only in memory.

We decided:

- Model calls are bounded by an **idle timeout**, reset on every streamed delta (default 90 s), plus a hard cap on the whole call (default 15 min). Both values and prep concurrency are user settings.
- An idle timeout is retried once before the chapter fails.
- Every extraction chunk is persisted as its own checkpoint.
- Stage 2 is two calls with a checkpoint between them: structure (clusters and edges), then questions.
- Prep gets its own reasoning-level setting (default medium), instead of inheriting the deep tier's level.

A total timer can't tell a stalled upstream from a slow but healthy stream. The idle timer can. The hard cap still bounds runaway generations. User rulings: 裁决记录 D72d, D72e, D72f.

## Considered Options

- **Just raise or expose the total timeout.** This treats the symptom. Long chapters on slow providers still fail, and every failure costs a full window.
- **Provider background or batch modes** (e.g. OpenAI Responses `background` with polling). This removes the problem, but only on providers that support it. It also conflicts with the shared SSE adapters and the ACP path.
- **Keep the combined `prep-cluster-questions` call.** One call is cheaper on input tokens. But its output (clusters, edges, pre-reading questions, checkpoints and one variant per object) is the largest in the pipeline, and a timeout throws all of it away.

## Consequences

The design's 120 s per-call default (§14.3) is superseded for prep. Undici's 300 s `headersTimeout` must be raised on a custom dispatcher, or long first-token waits behind a proxy fail before the idle timer applies.
