import type { DeliverableFileMetadata } from './deliverable-file-types';
export interface ArtifactReference extends Omit<DeliverableFileMetadata, 'blobId' | 'sha256' | 'contentRef'> {
  id: string;
  agentId: string;
  title: string;
  name: string;
  summary: string;
  revision: number;
  preview: string;
}
/** Immutable delivery snapshot. Working-file edits never change an already delivered version. */
export interface AgentArtifact extends ArtifactReference {
  fileId: string;
  blobId?: string;
  contentRef?: import('./deliverable-file-types').WorkspaceContentReference;
  sha256?: string;
  content: string;
  conversationId: string;
  sourceMessageIds: string[];
  runId: string;
  workId?: string;
  createdAt: string;
  notification: string;
}
