import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attachmentId, createAttachmentStore, type AttachmentStoreOptions } from "./attachments.js";
import { HttpError } from "./http-error.js";
import type { MessageAttachment } from "../src/types.js";

function fixture(t: TestContext, options: Partial<AttachmentStoreOptions> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "mewa-attachments-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, store: createAttachmentStore({ directory, ...options }) };
}
function attachment(bytes = Buffer.from("private file"), name = "测试.txt", type: "image" | "file" = "file", mime = "text/plain"): MessageAttachment {
  return { name, type, url: `data:${mime};base64,${bytes.toString("base64")}` };
}
const errorCode = (code: string) => (error: unknown) => error instanceof HttpError && error.code === code;

test("private attachment storage returns only an opaque authenticated URL and persists mode-0600 payload and metadata", t => {
  const { directory, store } = fixture(t);
  const bytes = Buffer.from("isolated synthetic attachment");
  const saved = store.save(attachment(bytes), "alice");
  assert.match(saved.id, /^[a-f0-9]{32}$/);
  assert.equal(attachmentId(saved.attachment.url), saved.id);
  assert.equal(saved.bytes, bytes.length);
  assert(!JSON.stringify(saved).includes(directory));
  assert(!JSON.stringify(saved).includes("base64"));
  assert.equal(statSync(join(directory, `${saved.id}.bin`)).mode & 0o777, 0o600);
  assert.equal(statSync(join(directory, `${saved.id}.json`)).mode & 0o777, 0o600);
  assert.deepEqual(store.read(saved.id).data, bytes);
  const restarted = createAttachmentStore({ directory });
  assert.deepEqual(restarted.read(saved.id).data, bytes);
  assert.equal(restarted.usage("alice").bytes, bytes.length);
  assert.equal(restarted.usage("bob").bytes, 0);
});

test("only sniffed raster images are inline; SVG, HTML, and MIME-spoofed images download with sandbox and nosniff", t => {
  const { store } = fixture(t);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");
  const picture = store.save(attachment(png, "image.png", "image", "image/png"), "alice");
  const inline = store.read(picture.id);
  assert.equal(picture.attachment.type, "image");
  assert.equal(inline.headers["Content-Type"], "image/png");
  assert.match(inline.headers["Content-Disposition"], /^inline;/);
  for (const [name, mime, source] of [
    ["vector.svg", "image/svg+xml", "<svg onload='alert(1)'/>"],
    ["fake.png", "image/png", "<html><script>alert(1)</script></html>"],
    ["page.html", "text/html", "<h1>untrusted document</h1>"],
  ]) {
    const saved = store.save(attachment(Buffer.from(source), name, "image", mime), "alice");
    const result = store.read(saved.id);
    assert.equal(saved.attachment.type, "file");
    assert.equal(result.headers["Content-Type"], "application/octet-stream");
    assert.match(result.headers["Content-Disposition"], /^attachment;/);
    assert.equal(result.headers["X-Content-Type-Options"], "nosniff");
    assert.match(result.headers["Content-Security-Policy"], /sandbox/);
    assert.equal(result.headers["Cache-Control"], "private, no-store");
  }
  const explicitFile = store.save(attachment(png, "raw.png", "file", "image/png"), "bob");
  assert.match(store.read(explicitFile.id).headers["Content-Disposition"], /^attachment;/);
});

test("aggregate quota and file-count limits are owner scoped; deleting a file releases capacity", t => {
  const { store } = fixture(t, { quotaBytes: 6, maxFilesPerOwner: 2 });
  const first = store.save(attachment(Buffer.from("abc")), "alice");
  store.save(attachment(Buffer.from("def")), "alice");
  assert.throws(() => store.save(attachment(Buffer.from("g")), "alice"), errorCode("ATTACHMENT_QUOTA_EXCEEDED"));
  assert.equal(store.usage("alice").bytes, 6);
  const bob = store.save(attachment(Buffer.from("abcdef")), "bob");
  assert.equal(bob.bytes, 6);
  store.discard(first.id);
  store.discard(first.id);
  store.save(attachment(Buffer.from("a")), "alice");
  assert.throws(() => store.save(attachment(Buffer.from("b")), "alice"), errorCode("ATTACHMENT_QUOTA_EXCEEDED"));
  assert.equal(store.usage("alice").bytes, 4);
});

test("empty, corrupt, non-data URLs and files above 3 MiB are rejected before writing; exact boundary succeeds", t => {
  const { directory, store } = fixture(t);
  for (const url of ["data:text/plain;base64,", "data:text/plain;base64,====", "data:text/plain;base64,A", "data:text/plain;base64,YQ", "https://example.test/private", "/api/attachments/abcd"]) {
    assert.throws(() => store.save({ name: "bad.txt", type: "file", url }, "alice"), errorCode("INVALID_ATTACHMENT"));
  }
  assert.throws(() => store.save(attachment(Buffer.alloc(3 * 1024 * 1024 + 1)), "alice"), errorCode("PAYLOAD_TOO_LARGE"));
  assert.deepEqual(readdirSync(directory), []);
  const limit = store.save(attachment(Buffer.alloc(3 * 1024 * 1024, 42)), "alice");
  assert.equal(store.read(limit.id).bytes, 3 * 1024 * 1024);
});

test("startup orphan pruning preserves live references and unrelated files, and removes incomplete writes", t => {
  const { directory, store } = fixture(t);
  const live = store.save(attachment(), "alice");
  const orphan = store.save(attachment(), "bob");
  const dangling = "a".repeat(32);
  writeFileSync(join(directory, `${dangling}.bin`), "interrupted upload", { mode: 0o600 });
  writeFileSync(join(directory, "keep.txt"), "unrelated sentinel");
  assert.deepEqual(store.prune([live.attachment.url, "https://example.test/unrelated", "/images/legacy.jpg"]), { removed: 2 });
  assert.deepEqual(store.read(live.id).data, Buffer.from("private file"));
  assert.throws(() => store.read(orphan.id), errorCode("ATTACHMENT_NOT_FOUND"));
  assert.equal(readFileSync(join(directory, "keep.txt"), "utf8"), "unrelated sentinel");
  assert.deepEqual(store.prune([live.attachment.url]), { removed: 0 });
});

test("path traversal is rejected and filenames cannot inject download headers", t => {
  const { store } = fixture(t);
  for (const id of ["../secret", "a".repeat(31), "a".repeat(33), `${"a".repeat(32)}/../x`, "A".repeat(32)]) {
    assert.throws(() => store.read(id), errorCode("ATTACHMENT_NOT_FOUND"));
    assert.throws(() => store.discard(id), errorCode("ATTACHMENT_NOT_FOUND"));
  }
  for (const url of ["/api/attachments/../secret", `/api/attachments/${"a".repeat(32)}?other=true`, `/api/attachments/${"a".repeat(32)}/more`]) assert.equal(attachmentId(url), undefined);
  const saved = store.save(attachment(Buffer.from("data"), '中文";\r\nX-Evil: true-\ud800.txt'), "alice");
  const disposition = store.read(saved.id).headers["Content-Disposition"];
  assert(!/[\r\n]/.test(disposition));
  assert.match(disposition, /filename\*=UTF-8''/);
  assert.match(disposition, /%E4%B8%AD%E6%96%87/);
});

test("corrupt stored metadata fails closed for download and quota accounting", t => {
  const { directory, store } = fixture(t);
  const saved = store.save(attachment(), "alice");
  writeFileSync(join(directory, `${saved.id}.json`), "{broken", { mode: 0o600 });
  assert.throws(() => store.read(saved.id), errorCode("ATTACHMENT_NOT_FOUND"));
  assert.throws(() => store.save(attachment(), "bob"), errorCode("ATTACHMENT_STORAGE_UNAVAILABLE"));
  assert.deepEqual(store.prune([]), { removed: 1 });
  assert.equal(store.save(attachment(), "bob").bytes, Buffer.byteLength("private file"));
});
