export type FileKind = 'document' | 'code' | 'spreadsheet' | 'archive' | 'text';
export type SpreadsheetCell = string | number | boolean | null | { formula: string };
export interface SpreadsheetSheet { name: string; rows: SpreadsheetCell[][]; header?: boolean; widths?: number[] }
export interface SpreadsheetFile { sheets: SpreadsheetSheet[] }
export interface FilePreview { sheets?: SpreadsheetSheet[]; files?: { name: string; content: string }[] }
export interface WorkspaceContentReference { blobId: string; sha256: string; bytes: number }
/** File bytes live in the private file store; state contains immutable references. */
export interface DeliverableFileMetadata {
  kind?: FileKind;
  mediaType?: string;
  bytes?: number;
  sha256?: string;
  blobId?: string;
  contentRef?: WorkspaceContentReference;
  filePreview?: FilePreview;
}
