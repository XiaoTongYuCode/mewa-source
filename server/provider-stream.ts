import { modelFailureDiagnostics, type ModelFailureDiagnostics } from './model-diagnostics.js';
import { messageParagraphs } from '../src/lib/message-paragraphs.js';

export interface CompletionResponse {
  usage?: unknown;
  /** Responses output items, including encrypted reasoning for tool continuation. */
  responsesOutput?: Record<string, unknown>[];
  choices?: { finish_reason?: unknown; message?: { content?: unknown; tool_calls?: unknown } }[];
}

export class CompletionStreamError extends Error {
  readonly diagnostics: ModelFailureDiagnostics;
  constructor(readonly code: string, readonly usage?: unknown, diagnostics?: ModelFailureDiagnostics) {
    super('这次回复没能完成，请稍后再试');
    this.name = 'CompletionStreamError';
    this.diagnostics = modelFailureDiagnostics(diagnostics);
  }
}

/** Internal serialization and reasoning are never ordinary reply paragraphs. */
export function hasInternalReplyMarkup(text: string): boolean {
  return /<\s*\/?\s*(?:think|analysis|reasoning|tool_?calls?|tool_results?|function_calls?|invoke)\b|<[|｜]+|\[\s*\/?\s*(?:TOOL_CALLS|BEGIN_TOOL|END_TOOL)\b/i.test(text);
}

/** Keep the final paragraph until stop; loose Markdown blocks need lookahead. */
export function completedReplyParagraphs(text: string): string {
  if (hasInternalReplyMarkup(text)) return '';
  const paragraphs = messageParagraphs(text);
  const complete = paragraphs.slice(0, -1);
  const previous = complete.at(-1), tail = paragraphs.at(-1)?.split('\n')[0] ?? '';
  // A trailing "2" or "-" may still become the next item of a loose list.
  if (previous && previous.split('\n').some(line => /^\s*(?:[-*+•]|\d+[.)])\s+\S/.test(line)))
    if (/^\s*(?:[-*+•]|\d+[.)]?)\s*$/.test(tail)) complete.pop();
  return complete.join('\n\n');
}

export function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    work.then(value => { signal.removeEventListener('abort', abort); resolve(value); }, error => { signal.removeEventListener('abort', abort); reject(error); });
  });
}

export interface StreamOptions {
  signal: AbortSignal;
  maxBytes?: number;
  /** Actual wire activity, including reasoning and SSE heartbeats. */
  onActivity?(): void;
  toolArgumentLimit?: number;
  /** Cumulative content only; reasoning and argument deltas never reach this callback. */
  onContent?(text: string): void | Promise<void>;
  onTools?(): void | Promise<void>;
}

/** Read the same physical response as bounded SSE or a compatible JSON fallback. */
export async function readCompletionResponse(response: Response, options: StreamOptions): Promise<CompletionResponse> {
  const { signal } = options;
  if (!response.body) throw new CompletionStreamError('MODEL_BODY_MISSING');
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true });
  const streaming = response.headers.get('content-type')?.toLowerCase().includes('text/event-stream') === true;
  // Eight maximum-size tool arguments plus SSE framing must remain valid.
  const wireLimit = 8 * 1024 * 1024;
  const maxBytes = Math.min(options.maxBytes ?? wireLimit, wireLimit);
  const argumentLimit = options.toolArgumentLimit ?? 256 * 1024;
  let bytes = 0, buffer = '', content = '', usage: unknown, finish: string | undefined, done = false, sawChoice = false, sawTools = false;
  let data: string[] = [];
  const tools = new Map<number, { id?: string; type?: string; function: { name: string; arguments: string } }>();
  const invalid = (code: string): never => { throw new CompletionStreamError(code, usage); };
  const notifyTools = async () => {
    if (sawTools) return;
    sawTools = true;
    await abortable(Promise.resolve(options.onTools?.()), signal);
  };
  const event = async () => {
    if (!data.length || done) { data = []; return; }
    const raw = data.join('\n').trim(); data = [];
    if (!raw) return;
    if (raw === '[DONE]') { done = true; return; }
    let value: any;
    try { value = JSON.parse(raw); } catch { return invalid('MODEL_SSE_INVALID_JSON'); }
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.error) return invalid('MODEL_SSE_INVALID_EVENT');
    if (value.usage != null) usage = value.usage;
    if (!Array.isArray(value.choices) || value.choices.length > 1) return invalid('MODEL_SSE_INVALID_CHOICES');
    if (!value.choices.length) return;
    const choice = value.choices[0];
    if (!choice || choice.index !== 0 || !choice.delta || typeof choice.delta !== 'object' || Array.isArray(choice.delta)) return invalid('MODEL_SSE_INVALID_CHOICE');
    sawChoice = true;
    const delta = choice.delta;
    if (finish && (delta.content || delta.tool_calls || delta.function_call)) return invalid('MODEL_SSE_AFTER_FINISH');
    if (delta.function_call != null) { await notifyTools(); return invalid('MODEL_SSE_LEGACY_CALL'); }
    if (delta.tool_calls != null) {
      await notifyTools();
      if (!Array.isArray(delta.tool_calls) || delta.tool_calls.length > 8) return invalid('MODEL_SSE_INVALID_TOOLS');
      for (const piece of delta.tool_calls) {
        if (!piece || !Number.isSafeInteger(piece.index) || piece.index < 0 || piece.index > 7) return invalid('MODEL_SSE_INVALID_TOOL_INDEX');
        const tool = tools.get(piece.index) ?? { function: { name: '', arguments: '' } };
        if (piece.id !== undefined) {
          if (typeof piece.id !== 'string' || !piece.id || piece.id.length > 200 || tool.id && tool.id !== piece.id) return invalid('MODEL_SSE_INVALID_TOOL_ID');
          tool.id = piece.id;
        }
        if (piece.type !== undefined) {
          if (piece.type !== 'function' || tool.type && tool.type !== piece.type) return invalid('MODEL_SSE_INVALID_TOOL_TYPE');
          tool.type = piece.type;
        }
        if (piece.function !== undefined) {
          if (!piece.function || typeof piece.function !== 'object' || Array.isArray(piece.function)) return invalid('MODEL_SSE_INVALID_FUNCTION');
          for (const field of ['name', 'arguments'] as const) {
            const part = piece.function[field];
            if (part === undefined) continue;
            if (typeof part !== 'string') return invalid('MODEL_SSE_INVALID_FUNCTION');
            tool.function[field] += part;
            if (tool.function[field].length > (field === 'name' ? 64 : argumentLimit)) return invalid('MODEL_SSE_TOOL_TOO_LARGE');
          }
        }
        tools.set(piece.index, tool);
      }
    }
    if (delta.content != null) {
      if (typeof delta.content !== 'string') return invalid('MODEL_SSE_INVALID_CONTENT');
      content += delta.content;
      if (content.length > 8000) return invalid('MODEL_SSE_CONTENT_TOO_LARGE');
      if (delta.content && !sawTools) await abortable(Promise.resolve(options.onContent?.(content)), signal);
    }
    if (choice.finish_reason != null) {
      if (typeof choice.finish_reason !== 'string' || finish && finish !== choice.finish_reason) return invalid('MODEL_SSE_INVALID_FINISH');
      finish = choice.finish_reason;
    }
  };
  const lines = async (ending = false) => {
    while (!done) {
      const match = /\r\n|\r|\n/.exec(buffer);
      if (!match || !ending && match[0] === '\r' && match.index === buffer.length - 1) break;
      const line = buffer.slice(0, match.index); buffer = buffer.slice(match.index + match[0].length);
      if (!line) await event();
      else if (line === 'data') data.push('');
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
  };
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    while (!done) {
      const chunk = await abortable(reader.read(), signal);
      if (chunk.value?.byteLength) options.onActivity?.();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) return invalid('MODEL_BODY_TOO_LARGE');
      buffer += decoder.decode(chunk.value, { stream: true });
      if (streaming) await lines();
    }
    buffer += decoder.decode();
    if (!streaming) {
      let value: CompletionResponse;
      try { value = JSON.parse(buffer); } catch { return invalid('MODEL_JSON_INVALID'); }
      if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid('MODEL_JSON_INVALID');
      return value;
    }
    if (!done) {
      await lines(true);
      if (buffer.trim()) {
        if (buffer.startsWith('data:')) data.push(buffer.slice(5).replace(/^ /, ''));
        else if (!buffer.startsWith(':')) return invalid('MODEL_SSE_INCOMPLETE_FRAME');
      }
      await event();
    }
    if (!sawChoice || !finish) return invalid('MODEL_SSE_INCOMPLETE');
    const ordered = [...tools.entries()].sort((first, second) => first[0] - second[0]);
    if (ordered.some(([index], position) => index !== position)) return invalid('MODEL_SSE_TOOL_GAP');
    return { usage, choices: [{ finish_reason: finish, message: { content, ...(ordered.length ? { tool_calls: ordered.map(([, tool]) => tool) } : {}) } }] };
  } catch (error) {
    // Retain any actual usage receipt; the caller preserves the abort reason.
    if (signal.aborted) throw new CompletionStreamError('MODEL_STREAM_ABORTED', usage);
    if (error instanceof CompletionStreamError) throw error;
    throw new CompletionStreamError('MODEL_STREAM_INTERRUPTED', usage);
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    try { reader.releaseLock(); } catch { /* Aborted pending reads are cancelled above. */ }
  }
}
