export interface AttachmentStorageUsage {
  bytes: number;
  files: number;
  quotaBytes: number;
  maxFiles: number;
}

export interface AttachmentCleanupResult {
  removedBytes: number;
  removedFiles: number;
  usage: AttachmentStorageUsage;
}
