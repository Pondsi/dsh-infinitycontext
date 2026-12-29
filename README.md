# dsh-infinitycontext

Long-term memory plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH).

Cross-session memory derived from the DSH session log · three-way recall (CJK unigram FTS + trigram FTS + vectors) · bounded auto-injection with source labels · knowledge base · world model · context compaction takeover.

Local-first. SQLite FTS5 + vector search. **Zero runtime dependencies.**

[中文文档](./说明.md) · [Sponsors](./SPONSORS.md)

---

## Install

```bash
npm install dsh-infinitycontext
```

or inside DSH:

```bash
dsh plugin --profile <profile> add dsh-infinitycontext
```

Installing disables DSH's built-in `compaction-basic`, `tool-result-pruner` and `image-offload`, and mounts this plugin's memory and compaction engine instead.

## Requirements

- `@deepseek-ai/dsh` **0.3.0-rc.4** (pinned exactly)
- Node **^24.22.3 || >=26.13.1**

---

## What it does

- **Derivation** — reads real conversation events (user, assistant, tool results) from the DSH session log. The session log is the source of truth for raw conversation, **but extracted knowledge and world-model entries exist only in this plugin's database** — there is currently **no rebuild or export path**, so losing the database loses them.
- **Recall** — unigram CJK index + trigram index + a **built-in vector channel** (bge-small-zh-v1.5 int8 ONNX on onnxruntime-web WASM, no native deps), fused with RRF into source-labelled cards; full content is fetched on demand by `seq` or `id`.
- **Auto-injection** — a bounded briefing is injected into each step, with source labels and an explicit statement that it is not user speech.
- **Tools (12)** — `memory_recall` (layered search), `memory_retrieve`, `world_search`, `world_associate` (TransE), `memory_stats`, `memory_grant` / `memory_revoke`, `memory_forget`, `memory_feedback`, `memory_archive` (with receipt), `memory_export` / `memory_import`.
- **Knowledge base** — entities, events, evidence anchors, lifecycle (observed → provisional → validated / deprecated).
- **Search order** — this session → already injected → summaries → extracted → raw history; only when every layer misses does the tool report `exhausted=true`.
- **Procedural experience** — reusable how-to entries (task family + steps + basis) with the same lifecycle as knowledge.
- **Archive + receipt** — full extraction, structured summary and a receipt recording what was actually committed.
- **Feedback loop** — the model can report an item as useful/useless; negative feedback down-weights it in injection scoring.
- **Automatic rebuild** — on corruption or lost derived entries the raw records are rebuilt from the DSH session log and re-extracted, with no manual step.
- **Export / import** — full JSON backup and idempotent restore.
- **World model** — six-coordinate entities (spatial size / shape / position / region, all optional and non-exclusive), bi-temporal validity, valence with z-score anchoring, credibility quadruple, source and relations; plus first-class negations, grounded inferences (deduplicated per evidence set, confidence averaged), defeaters with AGM contraction traces, interval arithmetic, reference-frame similarity transforms (Umeyama 2D closed form), TransE association and coverage-weighted embeddings.
- **Compaction takeover** — structured checkpoint summaries (decisions / todos / risks / key points), with extraction running before compaction.

## Visibility

| Content | Who can read | Auto-injected |
|---|---|---|
| Knowledge / world-model entries, `shared` | every session | only this session's |
| Knowledge / world-model entries, `private` | source session + explicit grant | only this session's |
| Conversation history (raw) | sessions in the same workspace (cwd) | never |

Visibility filtering runs before ranking: invisible entries neither rank nor consume result slots.

## Injection

- Candidates pass the visibility filter first, then score **relevance 0.5 > recency 0.2 > usage 0.2 > confidence 0.1**.
- Top **12** cards (configurable) under a **1600**-character budget, chosen by score-per-character.
- Entries already injected and unchanged are not repeated.
- Above 80% context pressure the count drops to about one third.
- The block is wrapped in `<WARMY-MEMORY>`, every item carries `session` / `self` / `layer` / `kind` / `confidence` / `time`, the header states that the content is retrieved memory rather than user speech, and this session's items are separated from other sessions'.

## Hard boundaries

Approval is silent and automatic, but bounded:

| Boundary | Rule |
|---|---|
| Facts need evidence | A `validated` entry must carry at least one evidence anchor pointing at a real record; without one it stays `observed` |
| Inferences and hearsay stay provisional | `inferred` / `hearsay` never auto-validate |
| Defeaters need evidence | A defeater must carry its own evidence and reason; the old entry is kept with a trace, never deleted |
| Confidence cap | Automatic approval caps confidence at **0.85** |
| No automatic widening | `private → shared` requires explicit authorisation; narrowing is automatic and traced |
| Audit trail | Every automatic decision is written to an audit table |

Granting access: when the model calls `memory_grant`, DSH shows an **approval card**. Only your approval on that card creates the grant; without it the tool reports no authorisation and the model must not claim one. Grants persist; there is currently **no revoke entry point** (removal requires editing the database directly).

## Extraction

- Mandatory before compaction when context is short.
- Also runs when idle, but only with new content and only past the volume and interval thresholds.
- Each session tracks `lastExtractedSeq` / `lastExtractedAt` / `count` / `lastChars`, so it never re-runs without new content.
- Extraction uses the model DSH is currently using, in a call separate from the current request.

## Configuration

| Field | Default | Meaning |
|---|---|---|
| `contextPercent` | 80 | Context budget percentage (10–100) that **fully** controls the compaction trigger (DSH's default 65536 headroom is set to 0, otherwise small-window models would never compact); the retained-tail ratio is derived from it and the summary output cap is fixed at 4096 tokens |
| `dataDir` | `~/.dsh-infinitycontext/<profile>` | Database directory, **isolated per profile** |
| `injectK` | 12 | Maximum injected cards per step |
| `injectChars` | 1600 | Character budget for the injected block |
| `hotMax` | 200 | Candidate cap for injection scoring |
| `extractMinEvents` | 20 | New-event threshold for idle extraction |
| `extractMinChars` | 4000 | New-character threshold for idle extraction |
| `extractMinIntervalMs` | 600000 | Minimum interval between extractions |
| `autoConfidenceCap` | 0.85 | Confidence cap for automatic approval |
| `embedding` | true | Enable the built-in embedder (off = lexical channels only) |
| `modelDir` | bundled `assets/model` | Embedding model directory |
| `forgetConfidence` | 0.85 | Confidence threshold for deleting a single record without approval |

## Known limitations

- **The database file is not encrypted.** `private` is read-time filtering, not encryption.
- **The package is large**: the bundled int8 embedding model is about 24 MB, so the published package is roughly 40 MB. The model loads once (1–2 s); each embedding then takes about 16 ms.
- **Very large corpora are not optimised.** HNSW kicks in at 5000 vectors; there is no sharding or binary quantisation beyond that.
- **Hot/cold is candidate trimming only** (by recency and usage); there is no separate cold archive.
- **Extraction quality depends on the model.** Evidence anchors are checked mechanically; the model's own confidence is not treated as proof.
- **Injected content enters the session log.** DSH requires model-visible content to be logged, so injections occupy context until compaction.
- **DSH version is pinned exactly.** Other versions are not guaranteed to work.
- **Two maths parts are still not wired**: interval arithmetic and reference-frame transforms with Umeyama — they need multi-observation aggregation and a frame model, which are new features rather than wiring. TransE association is exposed as `world_associate` but needs trained relation vectors first.

## License

[Pondsi Attribution License (with Additional Restrictions)](./LICENSE)

## Sponsors

If this project is useful to you, a coffee is welcome: [SPONSORS.md](./SPONSORS.md)
