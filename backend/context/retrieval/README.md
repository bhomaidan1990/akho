# Codebase retrieval and LLM selection

## Where listwise selection runs

The SIRA-inspired listwise selector runs only in NoRerankerRetrievalPipeline, after FTS and embedding retrieval have produced their candidate pools.

When a reranker is configured, retrieval.ts continues to route requests to RerankerRetrievalPipeline. The two strategies are intentionally alternatives: this change does not add a second LLM call on top of a configured reranker and does not change the reranker pipeline's behavior.

Recently edited/open files and repo-map results remain outside the listwise selection step.

## Failure behavior and prompt budget

The selector preserves the exact pre-existing FTS/embedding selection when it has too few candidates, cannot fit enough candidates within the prompt budget, receives an empty/malformed/out-of-range response, times out, or encounters a provider error.

A valid partial ranking is accepted and completed using the legacy FTS-then-embedding order. Duplicate indices are removed. Only indices actually shown to the model are accepted.

The prompt budget is bounded by both a fraction of the selected model's context length and an absolute token cap. Candidate snippets are progressively shortened (12 lines, 4 lines, then path only) so a large repository or long code chunks cannot produce an unbounded selection prompt. Repository snippets are explicitly treated as untrusted reference data.

The request timeout is enforced with both an abort signal and a promise race, so a provider that ignores cancellation cannot hold context retrieval open indefinitely.

## Diagnostics

The selector keeps process-local counters for selected results, fallback reasons, and latency. It emits an aggregate log every 20 selection attempts. Logs contain counts, latency, prompt-token usage, and candidate count; they do not contain query text, paths, or source code.

## Reproducible retrieval benchmark

The benchmark separates ground-truth generation, retrieval snapshots, and metric calculation so experiments can be repeated without committing source-code snippets or a local vector database.

### 1. Generate a ground-truth query set from Git history

Pin the target repository revision and use a fixed commit range to make the query set stable:

```bash
node backend/context/retrieval/benchmark/generate-git-cases.mjs \
  --repo . \
  --range <base-sha>..<target-sha> \
  --limit 120 \
  --output /tmp/retrieval-cases.jsonl
```

The generator uses non-merge commit subjects as query proxies and the files changed by each commit as expectedPaths. It records the commit SHA, initializes taskType to unclassified, and leaves baselinePaths and selectedPaths empty for the retrieval run to fill. The same pinned range and limit reproduce the same ground-truth queries. Review the generated queries, remove commits that are not representative coding tasks, and label taskType as bugfix, feature, refactor, test, docs, maintenance, or other.

Commit subjects are only a reproducible proxy for developer requests. For a stronger benchmark, add anonymized real developer prompts and manually reviewed expectedPaths; keep both query sources in the same JSONL format.

### 2. Capture both retrieval outcomes

For every query, run the same repository revision, FTS index, embedding index/model, candidate pool settings, and final K twice: once with the legacy FTS/embedding ordering and once with listwise selection enabled. Fill baselinePaths and selectedPaths with the ordered file paths in each final context. Do not mix model versions, repository revisions, or indexing configurations within one comparison.

For downstream coding quality, run the same coding model and task instructions against each context variant under the same decoding settings. Record whether the task's acceptance tests pass in baselineTaskSuccess and listwiseTaskSuccess. The evaluator compares downstream success only for tasks with both outcomes recorded; unpaired results are excluded from both rates. Omit these fields when the task was not executed.

A complete record looks like this:

```json
{
  "commit": "abc123",
  "query": "where is the parser?",
  "taskType": "bugfix",
  "expectedPaths": ["src/parser.ts"],
  "baselinePaths": ["src/index.ts", "src/parser.ts"],
  "selectedPaths": ["src/parser.ts", "src/index.ts"],
  "baselineTaskSuccess": true,
  "listwiseTaskSuccess": true
}
```

### 3. Calculate retrieval and coding-quality metrics

Run the evaluator from the repository root:

```bash
node backend/context/retrieval/benchmark/evaluate.mjs /tmp/retrieval-cases.jsonl 15
```

It reports Hit@K, micro Recall@K, and MRR@K overall and by taskType. If paired downstream outcomes are present, it also reports task-success rates for legacy and listwise context. Hit@K is the number of queries with at least one expected path in the first K results; Recall@K is the total number of expected paths found divided by the total number of expected paths; MRR@K averages the reciprocal rank of the first expected path, using zero for misses.

Keep the generated JSONL, pinned base/target SHAs, model identifiers, embedding/index configuration, and benchmark report together. The original 120-query aggregate in the PR description is an initial experiment, not a result independently reproduced by this evaluator; rerun the procedure above before using it as a release-quality claim.
