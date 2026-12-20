---
date: 2026-12-20
status: accepted
---

# Rank related pages with a local model

## Context

[Text search](search-prepared-text-in-a-resident-process.md) finds nothing when a question uses other words than the book.

## Decision

When no page matches, rank pages by shared words and by the similarity of multilingual E5 embeddings.
Run ONNX Runtime natively on the server.
Embed pages at low priority after text preparation, and key each result by its page text, model, and passage length.
Read the model from the state directory and check its SHA-256 digest.
Turn off the runtime's default telemetry before loading it.

## Alternatives

The WebAssembly runtime has no telemetry and one build for every platform.
It takes four times as long on the Raspberry Pi and twice the memory.

Embedding in the browser exceeds the shelf's transfer budget.

## Consequences

The image grows by 39 MB, and the search process by about 470 MB after the first question.
Installation unpacks 300 MB for platforms that Pageium never uses.
Revisit the runtime if an upgrade ignores the telemetry switch.

## Confirmation

Ask questions with known answers and unrelated questions.
Start without a model and check text search.
Check that the runtime writes no telemetry cache.
