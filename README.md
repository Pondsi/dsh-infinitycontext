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

- **Derivation** — reads real conversation events (user, assistant, tool results) from the DSH session log. The session log is the source of truth for raw conversation, **but extracted knowledge, world-model entries and procedural experience exist only in this plugin's database** — they are rebuilt from the session log on demand (see *Automatic rebuild*) and can be backed up with `memory_export`.
- **Recall** — unigram CJK index + trigram index + a **built-in vector channel** (bge-small-zh-v1.5 int8 ONNX on onnxruntime-web WASM, no native deps), fused with RRF into source-labelled cards; full content is fetched on demand by `seq` or `id`.
- **Auto-injection** — a bounded briefing is injected into each step, with source labels and an explicit statement that it is not user speech.
- **Tools (12)** — `memory_recall` (layered search), `memory_retrieve`, `world_search`, `world_associate` (TransE), `memory_stats`, `memory_grant` / `memory_revoke`, `memory_forget`, `memory_feedback`, `memory_archive` (with receipt), `memory_export` / `memory_import`.
- **Knowledge base** — entities, events, evidence anchors, lifecycle (observed → provisional → validated / deprecated).
- **Search order** — this session → already injected → summaries → extracted → raw history; only when every layer misses does the tool report `exhausted=true`. The message that carries the query verbatim is excluded, and a single-term lexical match does not count as a hit, so "definitely nothing" is a reachable answer.
- **Procedural experience** — reusable how-to entries (task family + steps + basis) with the same lifecycle as knowledge.
- **Archive + receipt** — full extraction, structured summary and a receipt recording what was actually committed; only the current session or a real session in the same workspace can be archived.
- **Feedback loop** — the model can report an item as useful/useless; negative feedback down-weights it in injection scoring.
- **Automatic rebuild** — a database that cannot be opened is moved aside and replaced, all raw conversation is replayed from the DSH session log, and lost derived entries are re-extracted per session. The rebuild resumes after an interruption (finished sessions are not redone) and covers the newest 20 sessions; rebuilt records get their vectors backfilled in bounded batches while idle.
- **Export / import** — full JSON backup and idempotent restore (`data` may be an object or a JSON string).
- **Hidden directives** — two AI-written instruction files (`quanjujiyi.md` global, `xiangmujiyi.md` per project) injected every step; see [中文文档](./说明.md).
- **World model** — six-coordinate entities (spatial size / shape / position / region, all optional and non-exclusive), bi-temporal validity, valence with z-score anchoring, credibility quadruple, source and relations; plus first-class negations, grounded inferences (deduplicated per evidence set, confidence averaged), defeaters with AGM contraction traces, interval arithmetic, reference-frame similarity transforms (Umeyama 2D closed form), TransE association (relation vectors are trained automatically after extraction) and coverage-weighted embeddings.
- **Compaction takeover** — structured checkpoint summaries (decisions / todos / risks / key points); extraction runs right after a compaction actually happens.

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

Granting access: when the model calls `memory_grant`, DSH shows an **approval card**. Only your approval on that card creates the grant; without it the tool reports no authorisation and the model must not claim one. Grants persist until revoked with **`memory_revoke`**, which narrows access and needs no approval card; after revocation the private entries are immediately invisible again.

## Extraction

- Runs right after a compaction actually happens (the raw conversation is already in this plugin's own database, so compaction cannot lose it).
- Also runs when idle, but only with new content and only past the volume and interval thresholds.
- Each session tracks `lastExtractedSeq` / `lastExtractedAt` / `count` / `lastChars`, so it never re-runs without new content.
- Extraction uses the model DSH is currently using, in a call separate from the current request.
- It also writes durable directives the model judges necessary, embeds the derived entries, and trains relation vectors for TransE.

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
- **The vector channel is a brute-force scan** over the **newest 20000** vectors (newest first); older records are only reachable through the two lexical channels. A HNSW module ships in the source tree but is **not wired**, so do not expect approximate-nearest-neighbour behaviour.
- **Relevance has a floor**: lexical hits that match only one query term are dropped, and vector hits must reach cosine 0.6. Very unusual phrasing may therefore be missed.
- **Hot/cold is candidate trimming only** (by recency and usage); there is no separate cold archive.
- **Extraction quality depends on the model.** Evidence anchors are checked mechanically; the model's own confidence is not treated as proof.
- **Rebuild has limits**: derived re-extraction covers the newest 20 sessions, and a full rebuild only restores what the DSH session log contains — imported data must be backed up with `memory_export` or it cannot be recovered.
- **Injected content enters the session log.** DSH requires model-visible content to be logged, so injections occupy context until compaction.
- **Workspace matching is a path-string comparison** (only leading/trailing whitespace and trailing separators are normalised), so a different drive-letter case on Windows counts as a different workspace.
- **DSH version is pinned exactly.** Other versions are not guaranteed to work.
- **Two maths parts are still not wired**: interval arithmetic and reference-frame transforms with Umeyama — they need multi-observation aggregation and a frame model, which are new features rather than wiring. TransE association (`world_associate`) trains relation vectors automatically after extraction and honestly reports when a relation has no trained vector.

## License

[Pondsi Attribution License (with Additional Restrictions)](./LICENSE)

## Sponsors

If this project is useful to you, a coffee is welcome: [SPONSORS.md](./SPONSORS.md)
