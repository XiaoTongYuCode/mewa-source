import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import type { MessageAttachment } from "../src/types.js";
import { HttpError } from "./http-error.js";

const ID_PATTERN = /^[a-f0-9]{32}$/;
const MAX_FILE_BYTES = 3 * 1024 * 1024;
const DEFAULT_QUOTA = 100 * 1024 * 1024;
export interface AttachmentMetadata {
  id: string;
  ownerId: string;
  name: string;
  type: "image" | "file";
  contentType: string;
  bytes: number;
  createdAt?: string;
}
type Metadata = AttachmentMetadata;
export interface AttachmentStoreOptions {
  directory: string;
  quotaBytes?: number;
  maxFilesPerOwner?: number;
}
export interface StoredAttachment {
  id: string;
  bytes: number;
  attachment: MessageAttachment;
}

export function attachmentId(url: string): string | undefined {
  const match = /^\/api\/attachments\/([a-f0-9]{32})$/.exec(url);
  return match?.[1];
}

function imageType(data: Buffer): string | undefined {
  if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (data.length >= 3 && data[0] === 255 && data[1] === 216 && data[2] === 255) return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(data.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (data.length >= 12 && data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return undefined;
}

export function prepareAttachment(attachment: MessageAttachment, ownerId: string, allowEmpty = false) {
  if (!ownerId || typeof ownerId !== "string" || typeof attachment.name !== "string" || !attachment.name.trim() || attachment.name.length > 250 || !["image", "file"].includes(attachment.type))
    throw new HttpError(400, "这个文件暂时无法发送，请重新选择", "INVALID_ATTACHMENT");
  const encoded = /^data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,([a-zA-Z0-9+/=]*)$/i.exec(attachment.url);
  if (!encoded || encoded[1].length > Math.ceil(MAX_FILE_BYTES / 3) * 4)
    throw new HttpError(encoded ? 413 : 400, encoded ? "文件太大了，请选择不超过 3 MB 的文件。" : "文件内容无法读取，请重新选择", encoded ? "PAYLOAD_TOO_LARGE" : "INVALID_ATTACHMENT");
  const data = Buffer.from(encoded[1], "base64");
  if ((!data.length && !allowEmpty) || data.toString("base64") !== encoded[1]) throw new HttpError(400, "文件为空或无法读取，请重新选择", "INVALID_ATTACHMENT");
  if (data.length > MAX_FILE_BYTES) throw new HttpError(413, "文件太大了，请选择不超过 3 MB 的文件。", "PAYLOAD_TOO_LARGE");
  const contentType = attachment.type === "image" ? imageType(data) : undefined;
  const metadata: Metadata = { id: randomBytes(16).toString("hex"), ownerId, name: Buffer.from(attachment.name.trim(), "utf8").toString("utf8"), type: contentType ? "image" : "file", contentType: contentType ?? "application/octet-stream", bytes: data.length, createdAt: new Date().toISOString() };
  return { data, metadata, stored: { id: metadata.id, bytes: data.length, attachment: { name: metadata.name, type: metadata.type, url: `/api/attachments/${metadata.id}`, size: attachment.size ?? `${data.length} B` } } satisfies StoredAttachment };
}

export function attachmentHeaders(file: Metadata) {
  const safeFallback = file.name.replace(/[^\x20-\x7e]|["\\;\r\n]/g, "_") || "attachment";
  const encodedName = encodeURIComponent(file.name).replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  return {
    "Content-Type": file.contentType,
    "Content-Disposition": `${file.type === "image" ? "inline" : "attachment"}; filename="${safeFallback}"; filename*=UTF-8''${encodedName}`,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cache-Control": "private, no-store",
  };
}

/** Private local storage. The caller must authorize every download against a current message and chat membership. */
export function createAttachmentStore(options: AttachmentStoreOptions) {
  const directory = resolve(options.directory);
  const quotaBytes = options.quotaBytes ?? DEFAULT_QUOTA;
  const maxFiles = options.maxFilesPerOwner ?? 1_000;
  if (!Number.isSafeInteger(quotaBytes) || quotaBytes < 1 || !Number.isSafeInteger(maxFiles) || maxFiles < 1)
    throw new Error("Attachment storage limits must be positive integers");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = (id: string, extension: "bin" | "json") => {
    if (!ID_PATTERN.test(id)) throw new HttpError(404, "没有找到这个附件", "ATTACHMENT_NOT_FOUND");
    return join(directory, `${id}.${extension}`);
  };
  const unlink = (filename: string) => {
    try { unlinkSync(filename); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  };
  const discard = (id: string) => {
    // Remove bytes first: interrupted deletion must never leave readable payload
    // without its metadata. Startup prune also handles either orphan half.
    unlink(path(id, "bin"));
    unlink(path(id, "json"));
  };
  const metadata = (id: string): Metadata => {
    const result = JSON.parse(readFileSync(path(id, "json"), "utf8")) as Metadata;
    if (result.id !== id || typeof result.ownerId !== "string" || !result.ownerId || typeof result.name !== "string" || !result.name || result.name.length > 250 || !["image", "file"].includes(result.type) || !Number.isSafeInteger(result.bytes) || result.bytes < 1 || result.bytes > MAX_FILE_BYTES || !["image/png", "image/jpeg", "image/webp", "image/gif", "application/octet-stream"].includes(result.contentType) || statSync(path(id, "bin")).size !== result.bytes)
      throw new Error("Invalid attachment metadata");
    return result;
  };
  const usage = (ownerId: string) => {
    let bytes = 0;
    let files = 0;
    for (const filename of readdirSync(directory)) {
      const match = /^([a-f0-9]{32})\.json$/.exec(filename);
      if (!match) continue;
      const file = metadata(match[1]);
      if (file.ownerId === ownerId) { bytes += file.bytes; files++; }
    }
    return { bytes, files, quotaBytes, maxFiles };
  };
  const save = (attachment: MessageAttachment, ownerId: string): StoredAttachment => {
    const prepared = prepareAttachment(attachment, ownerId);
    const bytes = prepared.data;
    let used: ReturnType<typeof usage>;
    try { used = usage(ownerId); }
    catch { throw new HttpError(503, "暂时无法保存附件，请稍后重试", "ATTACHMENT_STORAGE_UNAVAILABLE"); }
    if (used.bytes + bytes.length > quotaBytes || used.files >= maxFiles)
      throw new HttpError(413, "附件空间已满，请删除一些自己发送的含附件消息后重试", "ATTACHMENT_QUOTA_EXCEEDED");
    const saved = prepared.metadata;
    const id = saved.id;
    let payloadCreated = false;
    try {
      const descriptor = openSync(path(id, "bin"), "wx", 0o600);
      payloadCreated = true;
      try { writeFileSync(descriptor, bytes); } finally { closeSync(descriptor); }
      writeFileSync(path(id, "json"), JSON.stringify(saved), { flag: "wx", mode: 0o600 });
    } catch {
      if (payloadCreated) try { discard(id); } catch { /* Startup prune can clean a failed rollback. */ }
      throw new HttpError(503, "附件没能保存，请稍后重试", "ATTACHMENT_STORAGE_UNAVAILABLE");
    }
    return prepared.stored;
  };
  const read = (id: string) => {
    try {
      const file = metadata(id);
      const data = readFileSync(path(id, "bin"));
      return { data, bytes: file.bytes, headers: attachmentHeaders(file) };
    } catch { throw new HttpError(404, "没有找到这个附件", "ATTACHMENT_NOT_FOUND"); }
  };
  const prune = (referencedUrls: Iterable<string>) => {
    const keep = new Set([...referencedUrls].map(attachmentId).filter((id): id is string => !!id));
    const ids = new Set(readdirSync(directory).flatMap(filename => /^([a-f0-9]{32})\.(bin|json)$/.exec(filename)?.[1] ?? []));
    let removed = 0;
    for (const id of ids) if (!keep.has(id)) { discard(id); removed++; }
    return { removed };
  };
  const list = (ownerId: string): AttachmentMetadata[] => readdirSync(directory).flatMap(filename => {
    const id = /^([a-f0-9]{32})\.json$/.exec(filename)?.[1];
    if (!id) return [];
    const file = metadata(id);
    return file.ownerId === ownerId ? [{ ...file, createdAt: file.createdAt ?? statSync(path(id, "json")).mtime.toISOString() }] : [];
  });
  return { save, read, discard, usage, prune, list };
}
