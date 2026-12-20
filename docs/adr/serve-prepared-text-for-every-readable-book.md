---
date: 2026-12-20
status: accepted
---

# Serve prepared text for every readable book

## Context

Copy-restricted books return only [match positions](return-match-positions-for-copy-restricted-books.md).
The reader already streams their complete PDFs and lets readers select the text.
The exception adds a second matcher and prevents library search from showing excerpts.

## Decision

Serve [prepared page text](prepare-book-text-on-the-library-server.md) for every book that opens without a password.
Ignore the PDF copy permission in search.
[PDF.js permissions](https://github.com/mozilla/pdf.js/blob/v6.5.438/src/shared/util.js)

## Alternatives

Keeping positions for restricted books follows the publisher's flag but leaves library results without a passage to recognize.
Enforcing the flag throughout would also remove text selection and the original PDF from the reader.

## Consequences

The server no longer honors a publisher's request that viewers prevent copying.
Anyone who can open Pageium can fetch the text of any book they can already read there.
Revisit the decision before opening Pageium to people who may not read the originals.

## Confirmation

Check that a restricted fixture serves text and highlights matches, and that a password-required fixture serves none.
Start from a database that the previous release prepared and store its text again.
