---
date: 2026-12-20
status: accepted
---

# Search prepared text in a resident process

## Context

Library search covers titles and folders, so finding a passage means opening each book.
The server already holds the [text of every readable book](serve-prepared-text-for-every-readable-book.md).
Many Japanese words have only two characters.

## Decision

Keep one Node process that holds the prepared pages in memory and scans them for each query.
Return the page, a short passage, and the spelling found there, and let the reader find that spelling.

## Alternatives

The SQLite trigram index keeps memory flat but finds no query shorter than three characters.
[FTS5 trigram tokenizer](https://sqlite.org/fts5.html#the_trigram_tokenizer)

An index in the browser avoids the round trip but exceeds the shelf's transfer budget.

## Consequences

Memory use grows with the library text, and the first query after a start waits for loading.
Queries run one at a time.
Revisit an index when a query takes longer than half a second.

## Confirmation

Check that results follow added, replaced, and removed books.
Abandon a request and check that the same process answers the next one.
Open a result and check the highlighted page and the unchanged reading position.
