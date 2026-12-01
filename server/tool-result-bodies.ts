import { createHash } from "node:crypto";
import type { AgentResultArtifact, ResultScope } from "./agent-result-store.js";

export interface ToolResultBodyReference {
  storage: "postgres";
  sha256: string;
  byteLength: number;
  utf16Length: number;
}
export interface ToolResultBodyWrite extends ResultScope {
  id: string;
  contentVersion: string;
  text: string;
  length: number;
  body: ToolResultBodyReference;
}
export interface ToolResultBodyPage { content: string; length: number; sha256: string }
export interface ToolResultBodyReader {
  read(scope: ResultScope, id: string, contentVersion: string, offset: number, limit: number): Promise<ToolResultBodyPage | undefined>;
}

/** Versions are preserved verbatim for imported evidence; sha256 verifies bytes independently. */
export function toolResultBody(item: Pick<AgentResultArtifact, "id" | "ownerId" | "agentId" | "conversationId" | "contentVersion">, text: string): ToolResultBodyWrite {
  return { id: item.id, ownerId: item.ownerId, agentId: item.agentId, conversationId: item.conversationId, contentVersion: item.contentVersion,
    text, length: Array.from(text).length, body: { storage: "postgres", sha256: createHash("sha256").update(text).digest("hex"), byteLength: Buffer.byteLength(text), utf16Length: text.length } };
}

// Legacy source-less evidence remains subject to its original conservative
// policy without loading its entire body on every directory request.
const SINGLE_IDS = new Set(["id", "messageId", "message_id", "sourceMessageId", "source_message_id"]);
const ARRAY_IDS = new Set(["messageIds", "message_ids", "sourceMessageIds", "source_message_ids"]);
export function externalResultMetadata(item: AgentResultArtifact, body: ToolResultBodyWrite): AgentResultArtifact {
  const { text: _text, ...metadata } = item;
  if (item.sources === undefined && item.text !== undefined) {
    const ids = new Set<string>();
    const visit = (value: unknown) => {
      if (!value || typeof value !== "object") return;
      if (Array.isArray(value)) { value.forEach(visit); return; }
      for (const [key, child] of Object.entries(value)) {
        if (SINGLE_IDS.has(key) && typeof child === "string") ids.add(child);
        if (ARRAY_IDS.has(key) && Array.isArray(child)) for (const id of child) if (typeof id === "string") ids.add(id);
        visit(child);
      }
    };
    try { visit(JSON.parse(item.text)); metadata.legacySourceIds = [...ids]; }
    catch { metadata.legacySourceInvalid = true; }
  }
  return { ...metadata, length: body.length, body: body.body };
}
