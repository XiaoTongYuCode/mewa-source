import OSS from "ali-oss";
import { createAttachmentStore, prepareAttachment, attachmentHeaders, attachmentId, type AttachmentMetadata, type AttachmentStoreOptions, type StoredAttachment } from "./attachments.js";
import type { MessageAttachment } from "../src/types.js";
import { HttpError } from "./http-error.js";

type LocalStore = ReturnType<typeof createAttachmentStore>;
export type FileStore = { [Key in keyof LocalStore]: (...args: Parameters<LocalStore[Key]>) => ReturnType<LocalStore[Key]> | Promise<ReturnType<LocalStore[Key]>> } & { discardMany?(ids: string[]): void | Promise<void>; saveText?(name: string, content: string, ownerId: string): Promise<StoredAttachment> };
type AsyncFileStore = { [Key in keyof LocalStore]: (...args: Parameters<LocalStore[Key]>) => Promise<ReturnType<LocalStore[Key]>> };
export type FileStoreFactory = (scope: "attachments" | "avatars", options: AttachmentStoreOptions) => FileStore;
export function createFileMutationQueue() {
  let queue = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const result = queue.then(work);
    queue = result.then(() => {}, () => {});
    return result;
  };
}

/** SDK boundary also allows deterministic transport tests without a cloud account. */
export interface ObjectStorageClient {
  put(key: string, data: Buffer, options?: { headers: Record<string, string> }): Promise<unknown>;
  get(key: string): Promise<{ content?: Buffer }>;
  delete(key: string): Promise<unknown>;
  listV2(query: { prefix: string; "max-keys": number; "continuation-token"?: string }): Promise<{ objects?: { name: string }[]; isTruncated: boolean; nextContinuationToken?: string }>;
}

const unavailable = () => new HttpError(503, "文件存储暂时不可用，请稍后重试", "FILE_STORAGE_UNAVAILABLE");
const validId = (id: string) => /^[a-f0-9]{32}$/.test(id);

export function createOssFileStore(client: ObjectStorageClient, prefix: string, options: Pick<AttachmentStoreOptions, "quotaBytes" | "maxFilesPerOwner"> = {}): AsyncFileStore {
  const quotaBytes = options.quotaBytes ?? 100 * 1024 * 1024;
  const maxFiles = options.maxFilesPerOwner ?? 1_000;
  if (!Number.isSafeInteger(quotaBytes) || quotaBytes < 1 || !Number.isSafeInteger(maxFiles) || maxFiles < 1) throw new Error("File storage limits must be positive integers");
  const root = `${prefix.replace(/\/+$/, "")}/`;
  const index = new Map<string, AttachmentMetadata>();
  const key = (id: string, extension: string) => {
    if (!validId(id)) throw new HttpError(404, "没有找到这个文件", "ATTACHMENT_NOT_FOUND");
    return `${root}${id}.${extension}`;
  };
  const list = async () => {
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const page = await client.listV2({ prefix: root, "max-keys": 1000, ...(token ? { "continuation-token": token } : {}) });
      for (const object of page.objects ?? []) {
        if (object.name.startsWith(root) && /^[a-f0-9]{32}\.(bin|json)$/.test(object.name.slice(root.length))) keys.push(object.name);
      }
      const next = page.isTruncated ? page.nextContinuationToken : undefined;
      if (page.isTruncated && (!next || next === token)) throw new Error("Invalid OSS pagination");
      token = next;
    } while (token);
    return keys;
  };
  let initialized: Promise<void> | undefined;
  const initialize = () => initialized ??= (async () => {
    const entries = new Map<string, AttachmentMetadata>();
    for (const name of await list()) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(root.length, -5);
      const content = (await client.get(name)).content;
      if (!Buffer.isBuffer(content)) throw new Error("Invalid OSS metadata response");
      const file = JSON.parse(content.toString("utf8")) as AttachmentMetadata;
      if (file.id !== id || typeof file.ownerId !== "string" || !file.ownerId || typeof file.name !== "string" || !file.name || file.name.length > 250 || !["image", "file"].includes(file.type) || !Number.isSafeInteger(file.bytes) || file.bytes < 1 || file.bytes > 3 * 1024 * 1024 || !["image/png", "image/jpeg", "image/webp", "image/gif", "application/octet-stream"].includes(file.contentType)) throw new Error("Invalid OSS file metadata");
      entries.set(id, file);
    }
    for (const [id, file] of entries) index.set(id, file);
  })().catch(() => { initialized = undefined; throw unavailable(); });
  // Reserve quota and object lifetime together across concurrent uploads/prunes.
  let queue = Promise.resolve();
  const serialize = <T>(work: () => Promise<T>): Promise<T> => {
    const result = queue.then(work);
    queue = result.then(() => {}, () => {});
    return result;
  };
  const usage = (ownerId: string) => {
    const files = [...index.values()].filter(file => file.ownerId === ownerId);
    return { bytes: files.reduce((sum, file) => sum + file.bytes, 0), files: files.length, quotaBytes, maxFiles };
  };
  const discard = async (id: string) => {
    try { await client.delete(key(id, "bin")); await client.delete(key(id, "json")); index.delete(id); }
    catch { throw unavailable(); }
  };
  return {
    usage: async ownerId => { await initialize(); return usage(ownerId); },
    list: async ownerId => { await initialize(); return [...index.values()].filter(file => file.ownerId === ownerId).map(file => ({ ...file })); },
    save: (attachment: MessageAttachment, ownerId: string) => serialize(async (): Promise<StoredAttachment> => {
      const prepared = prepareAttachment(attachment, ownerId);
      await initialize();
      const used = usage(ownerId);
      if (used.bytes + prepared.data.length > quotaBytes || used.files >= maxFiles) throw new HttpError(413, "附件空间已满，请删除一些自己发送的含附件消息后重试", "ATTACHMENT_QUOTA_EXCEEDED");
      const { id } = prepared.metadata;
      try {
        await client.put(key(id, "bin"), prepared.data, { headers: { "Content-Type": prepared.metadata.contentType, "x-oss-object-acl": "private" } });
        await client.put(key(id, "json"), Buffer.from(JSON.stringify(prepared.metadata)), { headers: { "Content-Type": "application/json", "x-oss-object-acl": "private" } });
        index.set(id, prepared.metadata);
        return prepared.stored;
      } catch {
        try { await discard(id); } catch { /* Startup pruning retries incomplete uploads. */ }
        throw unavailable();
      }
    }),
    read: async id => {
      await initialize();
      const file = index.get(id);
      if (!file) throw new HttpError(404, "没有找到这个文件", "ATTACHMENT_NOT_FOUND");
      try {
        const { content: data } = await client.get(key(id, "bin"));
        if (!Buffer.isBuffer(data) || data.length !== file.bytes) throw new Error("Invalid OSS file size");
        return { data: Buffer.from(data), bytes: file.bytes, headers: attachmentHeaders(file) };
      } catch (error) {
        if ((error as { code?: string }).code === "NoSuchKey") throw new HttpError(404, "没有找到这个文件", "ATTACHMENT_NOT_FOUND");
        throw unavailable();
      }
    },
    discard: id => serialize(() => discard(id)),
    prune: urls => serialize(async () => {
      await initialize();
      const keep = new Set([...urls].map(attachmentId).filter(Boolean));
      try {
        const ids = new Set((await list()).map(name => name.slice(root.length).split(".")[0]));
        let removed = 0;
        for (const id of ids) if (!keep.has(id)) { await discard(id); removed++; }
        return { removed };
      } catch { throw unavailable(); }
    }),
  };
}

export function configuredFileStoreFactory(env: NodeJS.ProcessEnv = process.env): FileStoreFactory {
  const backend = env.MEWA_FILE_STORE_BACKEND || "local";
  if (backend === "local") return (_scope, options) => createAttachmentStore(options);
  if (backend !== "oss") throw new Error("MEWA_FILE_STORE_BACKEND must be local or oss");
  const required = (name: string) => { const value = env[name]?.trim(); if (!value) throw new Error(`${name} is required for OSS file storage`); return value; };
  const prefix = env.MEWA_OSS_PREFIX?.trim() || "mewa";
  if (!/^[a-zA-Z0-9][a-zA-Z0-9/_-]*$/.test(prefix)) throw new Error("MEWA_OSS_PREFIX must be a non-empty object prefix");
  const endpoint = env.MEWA_OSS_ENDPOINT?.trim();
  if (endpoint && !endpoint.startsWith("https://")) throw new Error("MEWA_OSS_ENDPOINT must use HTTPS");
  const client = new OSS({ region: required("MEWA_OSS_REGION"), bucket: required("MEWA_OSS_BUCKET"), accessKeyId: required("MEWA_OSS_ACCESS_KEY_ID"), accessKeySecret: required("MEWA_OSS_ACCESS_KEY_SECRET"), stsToken: env.MEWA_OSS_STS_TOKEN || undefined, endpoint: endpoint || undefined, cname: env.MEWA_OSS_CNAME === "true", secure: true, authorizationV4: true, timeout: 15_000 });
  return (scope, options) => createOssFileStore(client, `${prefix.replace(/\/+$/, "")}/${scope}`, options);
}
