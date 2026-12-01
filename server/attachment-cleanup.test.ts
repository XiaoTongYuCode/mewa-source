import test from "node:test";
import assert from "node:assert/strict";
import { selectOldAttachments } from "./attachment-cleanup.js";
import type { AttachmentMetadata } from "./attachments.js";

test("whole-file cleanup chooses oldest uploads for the byte target and also relieves a full file-count quota", () => {
  const files: AttachmentMetadata[] = [1, 2, 3, 4].map(index => ({ id: String(index), ownerId: "owner", name: `${index}.txt`, type: "file", contentType: "application/octet-stream", bytes: index === 1 ? 8 : 1, createdAt: `2026-10-0${index}T00:00:00Z` }));
  assert.deepEqual(selectOldAttachments([...files].reverse(), { bytes: 11, files: 4, quotaBytes: 11, maxFiles: 100 }).map(file => file.id), ["1"]);
  assert.deepEqual(selectOldAttachments([...files].reverse(), { bytes: 11, files: 4, quotaBytes: 100, maxFiles: 4 }).map(file => file.id), ["1", "2"]);
  assert.throws(() => selectOldAttachments([], { bytes: 0, files: 0, quotaBytes: 100, maxFiles: 4 }), { code: "ATTACHMENT_CLEANUP_UNAVAILABLE" });
});
