# Validoc — LLM extraction with human review

Upload a PDF → an LLM extracts typed fields, each with the exact quote it came from → a reviewer approves or corrects each value beside its quote → when a revised PDF arrives, reviews whose evidence didn't change carry over and only what changed is asked again.

```
apps/server   Fastify API + extraction worker (TypeScript, Postgres, BullMQ/Redis, Anthropic)
apps/web      React review UI (Vite, TanStack Query)
fixtures/     sample PDFs, manifest, expected fields per document type
```

## Run it

**Docker (everything):**
```bash
cp .env.example .env              # optional: set ANTHROPIC_API_KEY; without it a deterministic offline extractor is used
docker compose up --build -d      # postgres, redis, api (also serves the UI), worker
docker compose exec api npm run seed
open http://localhost:3001
```

**Local dev** (Node 22+, Postgres 16, Redis 7 running locally):
```bash
npm install
npm run dev:api      # :3001   (runs migrations on boot)
npm run dev:worker   # consumer + outbox relay + sweeper
npm run dev:web      # :5173   (proxies API calls to :3001)
npm run seed
```

**What to click first**
1. The list shows the three seeded documents. Open **Invoice — Meridian Office Supplies**. Its five values are pending, each shown next to its quote, and the quote is highlighted in the document text.
2. Approve a few values and **Edit** one (corrections take a value and an optional note).
3. Click **Upload new version** and pick `fixtures/documents/invoice-001.v2.pdf`. Once it has extracted, exactly **2 values need review**: `due_date` and `total_amount`. Each shows its v1 value and review. The other 3 are **Carried over**, including your correction.
4. Switch between **v1 / v2** with the version buttons. v1 is read-only and keeps its reviews.
5. Open the market report. `median_household_income` is a **gap** with a reason, never a guess.

**Tests**
```bash
npm test                                   # unit: normalization, hallucination defense, carry-over on the real fixtures
npm -w @validoc/server run e2e             # end-to-end against a running stack (28 checks)
```

## Schema: how versions, values and reviews relate

```
documents 1─N document_versions 1─N extracted_values 1─N reviews
                     │                     │  └─ previous_value_id → same field in the previous extracted version
                     │                     └──── current_review_id → reviews (denormalized "latest review")
                     ├─ file_sha256 → files  (content-addressed PDF bytes)
                     └─ 1─N extraction_runs (attempts, lease, prompt, raw LLM response, error)
outbox (run_id) · system_state (redis epoch)
```

- **A version is immutable once extracted.** It stores its own `parsed_text`, so the evidence check and highlighting for vN always use vN's text, even after vN+1 exists or the parser changes.
- **One value per (version, field), gaps included** (`UNIQUE(version_id, field)`). A gap is `normalized_value = NULL` plus a required `gap_reason`. Database `CHECK` constraints make it impossible to store a value without a quote and offsets, or a gap without a reason.
- **Corrections are annotations, not replacements.** The extracted value is never edited. A review row holds `corrected_value` and `note`, and the *effective value* is the latest correction, falling back to the extracted value. This keeps "LLM said X / human said Y" auditable, and carry-over compares the LLM's evidence rather than human edits.
- **Reviews are append-only.** `extracted_values.review_state` / `current_review_id` mirror the latest review. They are updated in the same transaction, so progress counts are one indexed `GROUP BY`.
- **Carry-over adds a new review row** on the new version's value, with `carried_from_review_id` pointing at the original. Old versions and their reviews are never modified or deleted.

## How extraction is coordinated: Postgres vs Redis

**Postgres holds everything that matters** (documents, files, text, runs, values, reviews, retry schedule). **Redis only carries "work on run X"** and can be wiped at any moment.

```
API ── one transaction: version + run + outbox row + NOTIFY ──► Postgres
                                                     │ LISTEN + 5s poll
                       Relay (worker process) ───────┘──► BullMQ (jobId per outbox row) ──► Worker
                       Sweeper (every 15s): Redis-epoch check, expired leases, stuck runs
```

- **Upload never talks to Redis or the LLM.** It's one Postgres transaction that commits and returns `202` in about 20 ms. With Redis down, uploads still work.
- **Transactional outbox + relay.**
  - The relay claims outbox rows with `FOR UPDATE SKIP LOCKED`, calls `addBulk`, and marks them dispatched.
  - If Redis is down, the producer fails fast (no offline queue, 5 s timeout). The rows back off and go out when Redis returns.
  - Delivery is at-least-once, which is fine because the consumer is idempotent.
- **Claim with a fencing token.** One `UPDATE … RETURNING` takes a lease (`lease_token`, 60 s) and loads every input the job needs.
  - A heartbeat extends the lease every 20 s. If the heartbeat finds the lease gone (the run was superseded or taken over), the LLM call is aborted.
  - No database transaction is held while waiting on the LLM.
- **Commit is one transaction.**
  1. Lock the document row.
  2. Verify the lease is still ours.
  3. Insert all values.
  4. Plan and insert carry-over reviews.
  5. Mark the run and version `extracted`.

  A zombie worker whose lease was taken over can't write. A duplicate run hits the unique constraint.
- **Retries live in Postgres.**
  - Transient errors (429/5xx/timeouts/malformed output) put the run back to `queued` with a delayed outbox row (backoff). `attempts` (max 3) is counted in Postgres, so wiping Redis can't cause endless retries.
  - Permanent errors (unparseable or scanned PDF, 4xx, refusal, truncated output) fail immediately. Every failure stores its error, prompt and raw response.
  - **Retry** creates a new run.
- **Sweeper recovery:**
  - **Redis wiped:** a sentinel key in Redis mirrors a value in Postgres. If it's missing, Redis was flushed or restarted empty, and every `queued`/`extracting` run is re-dispatched from Postgres.
  - **Worker died:** an expired lease means the run is re-queued, or marked `failed` once its attempts are used up.
  - **Lost job:** a `queued` run with no recent dispatch is re-dispatched.

| Failure | Outcome |
|---|---|
| Redis down during upload | 202; runs once Redis is back (tested) |
| `FLUSHALL` mid-extraction, stack up or restarted | In-flight jobs still save to Postgres; queued jobs re-dispatched by the epoch check (tested) |
| Worker `kill -9` mid-LLM call | Lease expires, re-queued, completes once on attempt 2 (tested) |
| Same run dispatched 5× to 2 workers | 1 claim, 1 attempt, 5 values (tested) |
| LLM permanent / transient errors | `failed` at once / after 3 backed-off attempts; Retry works (tested) |
| Postgres down | API returns 503; uploads can be retried safely (sha256 dedup); leases expire, then recover |
| Review lands during carry-over | Both lock the document row; a late review on the old version gets 409, never silently lost (tested) |

## Extraction and the hallucination defense

- **Parsing:** `unpdf` (pdf.js) produces one text line per visual line.
- **LLM call:** an `LlmProvider` interface. The Anthropic adapter uses JSON-schema structured output, model `claude-opus-5-5` (set with `ANTHROPIC_MODEL`), low effort, and server-side refusal fallbacks. Each field comes back as `{found, raw_value, normalized_value, evidence, reason}`. Without a key, `FakeProvider` (deterministic regex rules) goes through the exact same validation path.
- **Validation in our code (the model is never trusted).** A value becomes a gap with a reason unless all of these hold:
  1. `evidence` appears **verbatim** in this version's text. Comparison ignores whitespace differences (line wraps, column spacing) but nothing else: it is case-sensitive, and smart quotes/dashes are folded to ASCII.
  2. `raw_value` appears inside the quote (catches "right quote, wrong number").
  3. `normalized_value` is valid for the field type (ISO date, decimal money, number, percent).
- **Missing context is never shown as a value.** Every read and every approve re-checks `text[start:end]` against the stored quote. If it doesn't match, the value is hidden and marked **Missing context**, approving it is refused (422), and the only action is entering the value manually.

## Re-extraction: what "unchanged" means

A new version is always extracted in full. Then, per field, a value is **unchanged** compared with an earlier value when:
1. the normalized value is the same (or both are gaps), **and**
2. the quoted passage is still there:
   - **Fast path:** the full normalized line(s) around the quote have the same hash.
   - **Fallback** (the model quoted a shorter or longer span this time): each version's evidence lines appear verbatim in the other version's text.

The comparison searches content, never offsets or line numbers, so inserted or moved lines don't matter. Comparing whole lines makes it robust to `$5,230.29` vs `Total Due: $5,230.29`. When unsure, it answers "changed": the cost is one extra review, never a wrongly carried approval.

- **Review memory:** a review carries from the **most recent** earlier version whose value is unchanged and was reviewed. Approvals and corrections both carry. A revert (v1 → v2 → v1 content) reuses v1's reviews.
- **Changed values** go back to pending, with `previous_value_id` pointing at the predecessor's value and review so the UI can show "Before (v1): 5230.29 — approved".
- **Duplicate detection, three levels:**
  1. A byte-identical file (sha256) creates no new document or version.
  2. A text-identical version (a re-exported PDF) reuses the earlier extraction and reviews with no LLM call. A *new* document whose text matches another is flagged.
  3. Otherwise, the field-level rules above apply.

## Decisions this brief left open

| Decision | Choice | Why |
|---|---|---|
| New version while previous still extracting | **Supersede.** The older in-flight version is marked `superseded` (file kept); its worker aborts at the next heartbeat or is rejected at commit. | Nobody can have reviewed an unfinished version, so carry-over comes from the latest *extracted* one. Rejecting pushes a race onto the user; queueing wastes an LLM call. |
| Which version is reviewable | Only the latest extracted version; older ones are read-only | Every review is then either carried over or explicitly rejected with 409 |
| Correction model | Annotation beside the value | Audit trail; carry-over keys on the LLM's evidence |
| Store parsed text vs re-parse | Store per version | Offsets and validation stay stable forever |
| UI updates | Polling every 2 s **only while something is extracting**, with ETags (unchanged polls get 304) | Few, coarse state changes; stateless, survives restarts, needs no pub/sub (which would live in the disposable Redis) |
| Approve all | Enabled once every pending card has been on screen; sends the exact state the reviewer saw (409 if anything changed); skips gaps and missing-context values | Speed without approving unseen or unverifiable data |
| Gaps | Count as pending; "Confirm absent" = approve, "Enter value" = correct | A gap is a decision too |

## What I cut, and what I'd do next

- **Cut:**
  - Authentication and reviewer identity (reviews have no `reviewer` column yet).
  - OCR for scanned PDFs (they fail with a clear reason).
  - Page-aware evidence for multi-page documents.
  - Detecting that a home-page upload is a revision of an existing document (today, versions are uploaded from the document page).
- **Not verified:** the Anthropic adapter is written against the current SDK but was run here only via the offline extractor, because no API key was available.
- **Next:**
  - Reviewer identity and per-review audit view.
  - A run-debug page in the UI (the API already exposes `GET /runs/:id`).
  - An eval set of real documents to tune the prompt and model/effort.
  - Highlight diffs between versions.

## At 10,000 documents

- **Storage:** PDFs to S3 or GCS, keyed by sha256 (Postgres keeps only the key).
- **Queues and cost:**
  - A global LLM concurrency/rate limiter, plus per-tenant queues for fairness.
  - The Batch API for bulk backfills.
  - Prompt caching for the shared system prompt.
  - Cost tracking per run.
- **Housekeeping:** partition or prune `outbox` and `extraction_runs`; the reconciler queries already use partial indexes.
- **Reads:** paginate and filter the list. Server-sent events become worth it once lists are large and many people watch them.
- **Long documents:** chunked prompts with page-aware evidence (page + offset) and per-chunk validation.
- **Data model:** move reviewer queues and assignment into the model; read replicas for the list and detail endpoints.
