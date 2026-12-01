import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import express from "express";
import { Pool } from "pg";
import { createDocumentParser, spreadsheetRange, validateParsedDocument, type ParsedDocument } from "./document-parser.js";
import type { CredentialCipher, PlatformScope } from "./agent-platform-types.js";
import { HttpError } from "./http-error.js";

const cipher: CredentialCipher = { seal: value => JSON.stringify(value), open: value => JSON.parse(value) };
// Explicit transport fixture. These tests verify Mewa's HTTP/database boundary, not Docling conversion quality.
const fixture: ParsedDocument = {
  schemaVersion: 1, parserVersion: "test-fixture", format: "xlsx", pageCount: null, ocrEnabled: false, ocrMode: "auto",
  chunks: [{ index: 0, text: "Quarterly revenue: 17", label: "table", locator: { ref: "#/tables/0" } }],
  tables: [], structure: {}, warnings: ["Saved Excel cache is not recalculated."],
  sheets: [{ name: "Sales", rows: 3, columns: 2, cells: [
    { address: "A1", row: 1, column: 1, type: "s", value: "revenue", formula: null, cachedValue: null },
    { address: "B1", row: 1, column: 2, type: "n", value: 17, formula: null, cachedValue: null },
    { address: "B2", row: 2, column: 2, type: "f", value: null, formula: "=B1*2", cachedValue: null },
  ] }],
};

test("document worker response and spreadsheet range reject unsafe/excessive output", () => {
  assert.equal(validateParsedDocument(fixture).chunks[0].locator.ref, "#/tables/0");
  assert.throws(() => validateParsedDocument({ ...fixture, chunks: [{ ...fixture.chunks[0], index: 5 }] }));
  assert.throws(() => validateParsedDocument({ ...fixture, pageCount: 41 }));
  assert.throws(() => validateParsedDocument({ ...fixture, chunks: [{ ...fixture.chunks[0], text: "a".repeat(8001) }] }));
  assert.deepEqual(spreadsheetRange("b2:d4"), { range: "B2:D4", firstRow: 2, lastRow: 4, firstColumn: 2, lastColumn: 4 });
  for (const value of ["A0", "A1:A9999", "A9:A2", "ZZZ1", "https://internal", "A1;DROP TABLE x"]) assert.throws(() => spreadsheetRange(value));
});

test("Docling configuration gates submission and read-only tool catalog", async () => {
  const pool = {} as Pool;
  const noService = createDocumentParser({ pool, cipher, env: {}, resolveAttachment: async () => ({ id: "x", name: "test.pdf", data: Buffer.from("x") }) });
  assert(!noService.definitions().some(d => d.function.name === "parse_document"));
  assert(noService.definitions().some(d => d.function.name === "read_document"));
  const service = createDocumentParser({ pool, cipher, env: { MEWA_DOCLING_URL: "http://127.0.0.1:8080", MEWA_DOCLING_API_KEY: "x".repeat(32) },
    resolveAttachment: async () => ({ id: "x", name: "test.pdf", data: Buffer.from("x") }), enqueue: async () => {} });
  assert(service.definitions().some(d => d.function.name === "parse_document"));
  assert(!service.definitions(true).some(d => d.function.name === "parse_document"));
  assert.throws(() => createDocumentParser({ pool, cipher, env: { MEWA_DOCLING_URL: "file:///etc/passwd" } }));
  await assert.rejects(service.prepare({ ownerId: "u", agentId: "a", conversationId: "c", runId: "r", readOnly: true }, { messageId: "m" }), (e: any) => e.status === 403);
});

test("PostgreSQL document cache persists, queues, isolates sources and rejects deleted attachments", { skip: !process.env.MEWA_TEST_DATABASE_URL }, async t => {
  const pool = new Pool({ connectionString: process.env.MEWA_TEST_DATABASE_URL });
  const ownerId = `document-test-${randomUUID()}`;
  const otherId = `document-test-${randomUUID()}`;
  const scope: PlatformScope = { ownerId, agentId: "agent", conversationId: "chat", runId: "run" };
  const pending: string[] = [];
  let calls = 0;
  let removed = false;
  let queueFails = false;
  let responseStatus = 200;
  const server = createServer(async (req, res) => {
    calls++;
    assert.equal(req.method, "POST");
    assert.equal(req.headers.authorization, `Bearer ${"k".repeat(32)}`);
    const url = new URL(req.url!, "http://localhost");
    assert.equal(url.pathname, "/convert");
    assert.equal(url.searchParams.get("filename"), "document.xlsx");
    const body = [];
    for await (const part of req) body.push(part);
    assert.equal(Buffer.concat(body).toString(), "explicit test workbook bytes");
    res.writeHead(responseStatus, { "Content-Type": "application/json" });
    res.end(JSON.stringify(fixture));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const address = server.address(); assert(address && typeof address !== "string");
  const env = { MEWA_DOCLING_URL: `http://127.0.0.1:${address.port}`, MEWA_DOCLING_API_KEY: "k".repeat(32) };
  const options = { pool, cipher, env,
    enqueue: async (id: string) => { if (queueFails) throw new Error("queue unavailable"); pending.push(id); },
    resolveAttachment: async (current: PlatformScope, messageId: string) => {
      if (removed || current.conversationId !== "chat" || !["source", "copy"].includes(messageId)) throw new HttpError(404, "source missing", "MISSING");
      return { id: "attachment", name: "sales.xlsx", data: Buffer.from("explicit test workbook bytes") };
    },
  };
  const parser = createDocumentParser(options);
  await Promise.all([parser.initialize(), parser.initialize()]);
  t.after(async () => {
    await parser.close();
    await pool.query("DELETE FROM mewa_documents WHERE owner_id=ANY($1::text[])", [[ownerId, otherId]]);
    await pool.end();
    await new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); });
  });
  const created = await parser.prepare(scope, { messageId: "source" });
  assert.equal(created.status, "pending");
  assert.equal(pending.length, 1);
  const id = String(created.documentId);
  assert((await parser.recoverPending()).includes(id));
  assert.equal((await parser.execute("read_document", { documentId: id }, scope)).status, "pending");
  await parser.process(id);
  assert.equal(calls, 1);
  await parser.process(id);
  assert.equal(calls, 1, "completed job redelivery does not reconvert");
  const recovered = createDocumentParser(options);
  const read = await recovered.execute("read_document", { documentId: id }, scope);
  assert.equal(read.status, "ready");
  assert.deepEqual(read.chunks, fixture.chunks);
  const cached = await recovered.prepare(scope, { messageId: "copy" });
  assert.equal(cached.documentId, id); assert.equal(cached.cached, true); assert.equal(pending.length, 1);
  const search = await parser.execute("search_document", { documentId: id, query: "REVENUE" }, scope);
  assert.equal(search.totalMatches, 1);
  const cells = await parser.execute("read_spreadsheet", { documentId: id, sheet: "Sales", range: "B1:B2" }, scope);
  assert.equal(cells.formulasRecalculated, false);
  assert.equal((cells.cells as any[])[1].formula, "=B1*2");
  assert.equal((cells.cells as any[])[1].cachedValue, null);
  await assert.rejects(parser.execute("read_document", { documentId: id }, { ...scope, ownerId: otherId }), (e: any) => e.status === 404);
  await assert.rejects(parser.execute("read_document", { documentId: id }, { ...scope, conversationId: "other-chat" }), (e: any) => e.status === 404);
  await assert.rejects(parser.execute("read_document", { documentId: id }, { ...scope, agentId: "other-agent" }), (e: any) => e.status === 404);
  removed = true;
  await assert.rejects(parser.execute("read_document", { documentId: id }, scope), (e: any) => e.code === "DOCUMENT_SOURCE_NOT_FOUND");
  removed = false;
  const isolated = await parser.prepare({ ...scope, ownerId: otherId }, { messageId: "source" });
  assert.notEqual(isolated.documentId, id, "content hashes cannot reveal another owner's cache");
  responseStatus = 503;
  await assert.rejects(parser.process(String(isolated.documentId)));
  assert.equal((await parser.execute("read_document", { documentId: isolated.documentId }, { ...scope, ownerId: otherId })).status, "failed");
  responseStatus = 200;
  await parser.prepare({ ...scope, ownerId: otherId }, { messageId: "source" });
  await parser.process(String(isolated.documentId));
  assert.equal((await parser.execute("read_document", { documentId: isolated.documentId }, { ...scope, ownerId: otherId })).status, "ready");
  queueFails = true;
  await assert.rejects(parser.prepare(scope, { messageId: "source", ocr: "never" }), (e: any) => e.code === "DOCUMENT_QUEUE_UNAVAILABLE");
  const recovering = await parser.recoverPending();
  assert(recovering.length >= 1, "persisted pending jobs can be recovered after an enqueue outage");
  const expired = await pool.query("UPDATE mewa_documents SET expires_at=now()-interval '1 day' WHERE owner_id=$1 AND ocr='never' RETURNING id", [ownerId]);
  await assert.rejects(parser.execute("read_document", { documentId: expired.rows[0].id }, scope), (e: any) => e.status === 404);

  const app = express(); app.use(express.json());
  parser.register(app, { actor: () => ({ id: ownerId }), assertOwner: req => {
    if (req.params.agentId !== "agent" || req.query.actorId === "other") throw new HttpError(403, "no", "NO");
    return { ownerId, agentId: "agent" };
  } });
  app.use((error: any, _req: any, res: any, _next: any) => res.status(error.status ?? 500).json({ error: error.message }));
  const api = createServer(app);
  await new Promise<void>(done => api.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>(done => { api.closeAllConnections(); api.close(() => done()); }));
  const apiAddress = api.address(); assert(apiAddress && typeof apiAddress !== "string");
  const url = `http://127.0.0.1:${apiAddress.port}/api/agents/agent/documents/${id}`;
  const listed = await fetch(`http://127.0.0.1:${apiAddress.port}/api/agents/agent/documents`);
  assert.equal(listed.status, 200);
  assert.deepEqual((await listed.json()).documents.map((entry: any) => entry.documentId), [id]);
  removed = true;
  const hidden = await fetch(`http://127.0.0.1:${apiAddress.port}/api/agents/agent/documents`);
  assert.deepEqual((await hidden.json()).documents, []);
  removed = false;
  const response = await fetch(`${url}?conversationId=chat`);
  assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal((await fetch(`${url}?conversationId=chat&actorId=other`)).status, 403);
  assert.equal((await fetch(`${url}?conversationId=other-chat`)).status, 404);
  assert.equal((await fetch(`${url}?conversationId=chat`, { method: "DELETE" })).status, 200);
  assert.equal((await fetch(`${url}?conversationId=chat`)).status, 404);
  await recovered.close();
});
