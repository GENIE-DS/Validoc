# CONTEST

> 100x context will be of 6hr. Complete the assignment and upload the recoding (optional) and github code link.

- [invoice-001.pdf](fixtures/documents/invoice-001.pdf) (1.6 KiB)

- [invoice-001.v2.pdf](fixtures/documents/invoice-001.v2.pdf) (1.7 KiB)

- [lease-excerpt-001.pdf](fixtures/documents/lease-excerpt-001.pdf) (1.7 KiB)

- [market-report-excerpt-001.pdf](fixtures/documents/market-report-excerpt-001.pdf) (1.7 KiB)

- [documents.json](fixtures/documents.json) (797 B)

- [expected-fields.json](fixtures/expected-fields.json) (897 B)

## The problem
Our clients send us documents as PDFs (invoices, leases, reports). We extract key values from them with an LLM, but extraction is never trusted blindly: a reviewer checks each extracted value against the exact passage it came from and approves or corrects it. And documents change — a client sends a revised version, and the work already reviewed must not be thrown away.

Build a small app that does this end to end:

1. **Ingest** a PDF document.
1. **Extract** values from it with an LLM.
1. **Review** each value in a web UI — see it beside its source quote, approve it or correct it.
1. **Re-extract** when a new version of the document arrives — carrying over reviews whose evidence didn't change.

## What we provide
- `fixtures/documents/` — four sample PDFs: an invoice, a **revised version of the same invoice**, a lease excerpt, and a market report excerpt. All 4 pdf present above
- `fixtures/documents.json` — the manifest: each document's id, type, title, and versions. Seed only version 1 of each document; the invoice's version 2 exists so you (and we) can exercise re-extraction by uploading it.
- `fixtures/expected-fields.json` — the fields to extract per document type.

## What you build

### 1. API (Node.js + TypeScript)
- `POST /documents` — upload a PDF (type + file).
- `POST /documents/:id/versions` — upload a new PDF for an existing document.
  - `GET /documents/:id` — current version, status (`queued`, `extracting`, `extracted`, `failed`), and the extracted values once ready.
- `POST /values/:id/review` — approve a value as-is, or correct it. Whether a correction replaces the value or lives beside it as an annotation is your call — pick one model and keep the API and UI consistent with it.
- `GET /documents/:id/progress` — counts of pending / approved / corrected / carried-over values.

Express, Nest, Fastify — your choice. **Postgres/mongodb is the system of record** for documents, values, and reviews. **Extraction work runs through a Redis-backed job queue** (BullMQ or similar). Draw the Redis/Postgres/mongo line carefully: Redis coordinates work; anything that must survive — extracted values, reviews, job outcomes a user can see — lives in Postgres/mongodb. Where exactly you put that line, and how the two stay consistent when one of them fails, is part of what we evaluate.

### 2. Extraction: PDF → LLM
The extraction itself is **LLM-based — this is not optional**. Parse the PDF's text (any library you like), send it to an LLM (Anthropic, OpenAI, or any provider with structured output — your choice), and ask for the document type's expected fields.

How extraction runs is yours to design, but these behaviors are required and we test them:

- **Uploading must feel instant.** `POST /documents` responds right away; extraction takes as long as the LLM takes, and the UI shows the document's status while it's underway. An upload must never wait for the LLM.
- **A restart server must not lose work.**
- **Extracting the same document version twice must not duplicate values** — however the second run happens (a retry, a crash recovery, an impatient user).
- **A failure is a state, not an exception.** An LLM or parsing error leaves the document visibly `failed` and retryable.
- **A Redis flush is not a disaster.** If we run `FLUSHALL` on Redis and restart the stack, no extracted value, review, or visible job outcome is lost, and any document that was mid-extraction ends up completed or visibly retryable — never stuck. We will do this.

And for the extraction's output:

- **Each extracted value must carry its evidence**: the exact passage of the document it came from. You must **validate that the quoted evidence actually appears verbatim in the parsed text of the version being extracted** — a value whose evidence doesn't appear there is stored as a **gap** (`value: null`, with a reason), never kept. This is your hallucination defense, and we test it.
- A field the LLM can't find is a **gap with a reason**, never a guess.
- Whether you store each version's parsed text or re-parse on demand is your call — but evidence validation and the review UI for version N must always work against version N's text, including after version N+1 exists.
- The sample documents are a page each — a full test cycle costs well under a dollar on any mainstream model. Keep the prompt and the raw LLM response stored or logged per extraction so it's debuggable.

### 3. Re-extraction and review carry-over
When a new version of a document is uploaded and extracted:

- A value whose **evidence is unchanged** between versions keeps its review (approval or correction) and is marked **carried over**.
- A value whose evidence **changed** goes back to **pending**, with the previous version's value and review shown beside it so the reviewer sees what changed.
- Nothing from the old version is deleted: earlier versions and their reviews remain queryable.
- A new version can arrive **while the previous one is still extracting**. Decide what happens — reject, queue, supersede — and document it. We will try it.

Deciding what "unchanged" means — and making it hold up when the whole document's text shifts around — is yours to design. Explain your approach in the README. The revised invoice in `fixtures/` changes two fields and leaves the rest alone; after uploading it, a reviewer should have exactly the changed values to re-review.

### 4. Review UI (React — Next.js or Vite, your choice)
- A document list with extraction status, current version, and review progress. Whether the UI polls, streams, or refreshes on demand is your call — pick what this problem actually needs and say why.
- A document detail view: each extracted value shown **beside its source quote** (highlighting the quote within the document text is a nice touch, not a requirement).
- Approve / correct actions per value. Corrections need a value and optionally a note.
- Gaps visible with their reasons, never hidden.
- After a re-extraction: carried-over values distinguishable from newly pending ones, and changed values showing their previous value and review.

Polish matters less than clarity: a reviewer should understand what needs their attention within five seconds of opening the page.

### 7. README
Short, written for an engineer joining the project:

- How to run it and what to click first.
- Your schema and why especially how versions, values, and reviews relate.
- How extraction is coordinated: what lives in Redis, what lives in Postgres/mongodb, and how they stay consistent when one fails.
- The open decisions this brief left you, what you chose, and why.
- What you cut for time, and what you'd do next.
- Anything you'd change at 10,000 documents.

## Rules
- **AI coding tools are allowed and expected.**
- **Any libraries you like.**


