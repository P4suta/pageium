---
date: 2026-12-20
status: accepted
---

# Prepare the library before it reaches the server

## Context

[Text extraction](prepare-book-text-on-the-library-server.md) and [page embedding](rank-related-pages-with-a-local-model.md) occupy a Raspberry Pi for minutes after a library or PDF.js change.

## Decision

Run the same preparation and render every page image on another computer that can read the books.
Copy the databases to the server and restart the service.
Start the server with preparation turned off.
Keep preparation after scans as the default for a single computer.

Compose file names before hashing them, so macOS and Linux agree on each book.

## Alternatives

Storing the result beside the books needs no SSH access, but ties search to the network share.

Preparing on the idle Pi keeps one computer, but repeats the load after PDF.js updates.

## Consequences

The server renders the images of a new book on demand, and the book joins library search after the next copy.
The server still embeds each question.
Build the image and prepare the library from one revision, because a different extractor hides the text.
Revisit the copy if a second person starts adding books.

## Confirmation

Compare the identifiers on both computers.
Serve a copied library without network access and check the number of searchable books.
