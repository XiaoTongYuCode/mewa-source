import { HttpError } from './http-error.js';
import type { FileKind } from '../src/deliverable-file-types.js';
export function validateWorkingFileName(value: unknown) {
  if (typeof value !== 'string' || value.length > 120) throw new HttpError(400, '文件名格式不正确', 'INVALID_TOOL_INPUT');
  const name = value.trim().normalize('NFC');
  if (!name || name.startsWith('.') || /[\\/\x00-\x1f\x7f<>:"|?*]/.test(name)) throw new HttpError(400, '请使用不含路径或特殊字符的文件名', 'INVALID_TOOL_INPUT');
  return name;
}
export const binaryExtension = (name: string) => /\.(?:xlsx?|docx?|pptx?|pdf|zip|png|jpe?g|webp|gif|parquet|sqlite|db|exe|bin)$/i.test(name);
export function textFileKind(name: string): FileKind {
  return /\.(?:md|markdown)$/i.test(name) ? 'document' : /\.(?:py|[cm]?js|[cm]?ts|tsx|jsx|sh|bash|go|rs|java|c|cpp|h|sql|css|html|r)$/i.test(name) ? 'code' : 'text';
}
