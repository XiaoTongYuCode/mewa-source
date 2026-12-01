# Docling document tools

Mewa parses PDF, DOCX, XLSX and PPTX attachments with a real, private Docling service. Agent state and document results live in PostgreSQL; a shared pg-boss document queue assigns work to a single conversion slot. Each conversion runs in a short-lived Python child process inside the shared Docling container, not a VM per Agent.

## Start the worker

`services/docling/Dockerfile` builds a CPU image with Docling, Tesseract English/Simplified Chinese, and prefetched layout/table models. Building needs access to PyPI, the PyTorch CPU index and Hugging Face. Runtime uses those local models, disables Docling remote services and external plugins, and sets Hugging Face offline mode. Do not expose port 8080 publicly. Attach the service only to the private application network; apply container memory/CPU/process limits and a read-only root filesystem with writable `/tmp`.

The application and worker need the same randomly generated `MEWA_DOCLING_API_KEY` (at least 24 characters). Keep it outside Git. Set the application's `MEWA_DOCLING_URL` to the fixed administrator-configured worker base URL, for example `http://docling:8080`. The model never supplies that URL. The Node background worker also needs these settings and the shared PostgreSQL URL. The Python worker accepts authenticated uploaded bytes only, and never takes a remote URL or user-selected filesystem path.

For local development:

```sh
uv venv --python 3.12 services/docling/.venv
uv pip install --python services/docling/.venv/bin/python -r services/docling/requirements.txt
services/docling/.venv/bin/docling-tools models download layout tableformer --output-dir .data/docling-models
# Install Tesseract and eng/chi_sim language data for PDF OCR.
# Configure MEWA_DOCLING_API_KEY and a loopback MEWA_DOCLING_URL in .env.
npm run dev:docling
# In a second terminal, start the app and embedded worker.
npm run dev
```

Run these commands from the repository root. The Python environment and model files persist in ignored local directories. `dev:docling` loads `.env`, passes only the parser's key and basic process environment to Python, enables offline models, and binds only to loopback. PostgreSQL must already be running with the dedicated role and database named in `MEWA_DATABASE_URL`; copying `.env` does not copy that database or Google OAuth tokens.

`GET /health` reports the installed parser version and single-slot concurrency. It does not claim that a sample PDF or OCR model has been exercised. `POST /convert?filename=document.pdf&ocr=auto` accepts a raw body with `Authorization: Bearer …` and returns the bounded Mewa document schema. The worker returns 503 while busy; pg-boss is responsible for retrying.

## User flow and tools

1. Upload a supported file in the Agent's private chat.
2. `list_attachments` finds its message ID. `parse_document(messageId, ocr)` stores the authorized input and queues a durable job.
3. The tool returns a document ID and `pending`, `processing`, `ready` or `failed`. An accepted job is not evidence that parsing finished. Poll `read_document` in a later turn until ready.
4. `read_document(documentId, startChunk, limit)` returns up to five source chunks and their real locators. `search_document(documentId, query)` returns up to ten excerpts with locators.
5. `read_spreadsheet(documentId)` lists sheets. Supplying `sheet` and an A1 `range` returns up to 200 cells with stored values, original formulas and cached formula results.

This version provides attachment parsing, retrieval and spreadsheet reading. It does not author Office files, render a PDF preview or recalculate Excel formulas. OCR applies to PDF pages; text embedded only as images in DOCX/PPTX is not automatically transcribed.

`auto` OCR uses a conservative heuristic: if any PDF page has fewer than 20 extracted text characters, enable Tesseract for that PDF. It can miss image text on otherwise text-rich pages, and can enable OCR on an intentionally blank page. Choose `always` to enable OCR explicitly or `never` to skip it. This choice is reported in results. `always` enables OCR for image regions; it does not force replacing every existing text layer.

Locators come from Docling provenance. PDF pages and PPTX slides are retained where provided. DOCX pagination depends on rendering and is not invented; reference its element paths instead. Tables retain structured rows/cells and locators in PostgreSQL alongside text chunks.

Excel values are extracted separately through openpyxl, using both formula and `data_only` readers. The `formula` field contains the original formula; `cachedValue` is the value last saved by an Excel-compatible application, or null. Caches may be stale. `formulasRecalculated` is always false. Blank cells are omitted from the range response.

## Storage, limits and authorization

- The primary service resolves source messages through its existing current-user/chat authorization before every submit or read. Each document source records owner, Agent, chat, message and attachment identity.
- Reads recheck that the source message/attachment still exists and that its bytes match the fingerprint. Knowing a document ID does not grant access. Removing the source or current chat access removes access to its parsed cache.
- Cache reuse is scoped to owner + SHA-256 fingerprint + file format + OCR mode. Sharing identical content between different owners does not reveal the existence of another owner's document. Another Agent/chat needs its own authorized source mapping.
- Worker processes receive only persisted document IDs; they cannot choose arbitrary attachment paths. The isolated background worker can finish a job already authorized at submission, but later reads still require current source authorization.
- Cached documents expire after seven days. Expired entries cannot be read; startup and new owner submissions delete expired rows. Input and parsed results are removed together with source mappings. A delete API permits immediate cache removal.
- Per owner: at most 100 cached documents and 100 MiB of source bytes. Per document: 3 MiB source, 40 PDF pages/PPTX slides/XLSX sheets, 20,000 populated spreadsheet cells, 1,000 chunks, two million extracted text characters and 8 MiB structured output. The Office archive is limited to 1,500 entries and 32 MiB expanded data; XML entities, path traversal, excessive expansion and non-hyperlink external relationships are rejected. Sparse worksheet dimensions are bounded before conversion.
- Conversion subprocess timeout defaults to 180 seconds (maximum 300 through `DOCLING_TIMEOUT_SECONDS`); the application request currently allows 210 seconds, so keep the worker timeout at or below 180 unless coordinating both limits. Uploads time out after 30 seconds. A timed-out child process group is killed; client disconnection also cancels and kills its conversion before releasing the shared slot. The application disables redirects and limits HTTP output before JSON decoding.
- Results are treated as untrusted document content, never Agent instructions. Extracted text is not logged by the Python worker. Tokens only include the requested excerpts/cells, not the entire document.

Session advisory locks prevent concurrent duplicate conversion of a document. A redelivered completed job returns without reconversion. An interrupted worker releases its lock; `recoverPending()` lists persisted pending/processing IDs so the host can recreate jobs after restart. Submission survives an enqueue outage, and a later submission reuses that pending record. Failed jobs are visible and can be resubmitted.

## API and integration

`createDocumentParser` exposes `initialize`, `prepare`, `process`, `recoverPending`, `execute`, `definitions`, `capabilities`, `register` and `close`. `resolveAttachment(scope, messageId)` is required by interactive tool/API access; `enqueue(documentId)` sends a durable pg-boss job. The standalone background worker invokes `process(documentId, signal)` using PostgreSQL and internal Docling credentials.

Routes use the existing Agent owner authentication:

- `GET /api/agents/:agentId/documents` lists currently accessible document summaries with their chat ID.
- `POST /api/agents/:agentId/documents` with `conversationId`, `messageId`, optional `ocr`.
- `GET /api/agents/:agentId/documents/:documentId?conversationId=…&startChunk=0&limit=3`.
- `GET /api/agents/:agentId/documents/:documentId/spreadsheet?conversationId=…&sheet=Sales&range=A1:D20`.
- `DELETE /api/agents/:agentId/documents/:documentId?conversationId=…` removes the owner's parsed cache, leaving the original chat attachment intact.

Tables: `mewa_documents` and `mewa_document_sources`. Tool submission is omitted in read-only tasks; existing authorized document reading is still available. If Docling is not configured, the catalog reports this and never claims to have parsed a document.

## Verification

```sh
MEWA_TEST_DATABASE_URL=postgresql://… npx tsx --test server/document-parser.test.ts
cd services/docling
.venv/bin/python -m unittest -v test_convert.py test_app.py
# With prefetched models, optionally test a real local PDF and its chosen OCR mode:
MEWA_DOCLING_TEST_PDF=/absolute/path/sample.pdf MEWA_DOCLING_TEST_OCR=auto .venv/bin/python -m unittest -v test_convert.RealDoclingOfficeTests.test_real_pdf_optional
```

The TypeScript tests use a clearly named HTTP transport fixture with a real temporary PostgreSQL database to test persistence, deduplication, permissions, queue outages, retries and APIs. They are not evidence of Docling conversion. The Python tests construct actual Office files and invoke the installed Docling converter, including table extraction, slide provenance and real formula/cache fields. PDF/OCR tests are separately opt-in because they need model weights and Tesseract.

Validation on 2026-10-11 and 2026-10-12 used Python 3.12 and the pinned Docling 2.137.0. The document persistence tests passed against a real temporary PostgreSQL database, including concurrent schema initialization; the complete platform rerun passed 23 tests with no skips. The latest Python rerun passed all 11 tests, including real DOCX/XLSX/PPTX conversion, scanned-PDF OCR, HTTP subprocess conversion, cancellation and limits, using local CPU layout/TableFormer weights and `HF_HUB_OFFLINE=1`.

The persistent local service now includes Tesseract 5.5.2 with English and Simplified Chinese language data. Real HTTP/subprocess DOCX conversion passed. A scanned PDF with zero embedded text triggered `ocr=auto`, producing one page and five chunks with the expected English, Chinese and page provenance. Unauthenticated conversion returned 401, a second concurrent request returned 503 with `Retry-After: 10`, and a service restart recovered its healthy loopback-only listener. This verifies actual OCR rather than only the configured dependency.

The browser extension's file-access restriction prevented the scanned-PDF upload through the Mewa UI, so that UI path remains unverified; the separate HTTP/OCR checks passed. The Docker image was reviewed but not built or run on this host, which has no Docker runtime. No production deployment is claimed.

## Official references

- [Docling supported formats](https://docling-project.github.io/docling/usage/supported_formats/)
- [DocumentConverter API and size/page limits](https://docling-project.github.io/docling/reference/document_converter/)
- [Model prefetching and offline operation](https://docling-project.github.io/docling/usage/advanced_options/)
- [PDF pipeline and OCR options](https://docling-project.github.io/docling/reference/pipeline_options/)
- [openpyxl formula handling](https://openpyxl.readthedocs.io/en/stable/simple_formulae.html)
