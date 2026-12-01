import type { ModelMessage } from './agent-context.js';
import type { AgentToolDefinition } from './agent-tool-types.js';
import { abortable, CompletionStreamError, type CompletionResponse, type StreamOptions } from './provider-stream.js';

type Item = Record<string, any>;
const object = (value: unknown): value is Item => !!value && typeof value === 'object' && !Array.isArray(value);

const explicitShortCache = (model: string, chatgptPlan: boolean) => !chatgptPlan && ['gpt-6.1-terra', 'gpt-6-luna'].includes(model);

/** Older usage frames report only total cache writes. These requests explicitly
 * use one 30-minute lifetime, so the missing breakdown is known, not estimated. */
export function responsesBillingUsage(usage: unknown, model: string, chatgptPlan: boolean): unknown {
  if (!explicitShortCache(model, chatgptPlan) || !object(usage) || !object(usage.input_tokens_details)) return usage;
  const details = usage.input_tokens_details;
  if (details.cache_write_tokens_details !== undefined || !Number.isSafeInteger(details.cache_write_tokens) || details.cache_write_tokens < 0) return usage;
  return { ...usage, input_tokens_details: { ...details, cache_write_tokens_details: { ttl_30m_tokens: details.cache_write_tokens, ttl_12h_tokens: 0 } } };
}

export function responsesEndpoint(baseUrl: string): string | undefined {
  try {
    const url = new URL(baseUrl);
    if (url.username || url.password || url.search || url.hash ||
        url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) return;
    const path = url.pathname.replace(/\/+$/, '');
    url.pathname = path.endsWith('/responses') ? path : `${path}/responses`;
    return url.href;
  } catch { return; }
}

/** Keep Mewa's tool execution and permission checks independent of wire format. */
export function responsesInput(messages: ModelMessage[]): Item[] {
  return messages.flatMap((message): Item[] => {
    if (Array.isArray(message.responses_output)) return message.responses_output;
    if (message.role === 'tool') return [{ type: 'function_call_output', call_id: message.tool_call_id, output: message.content }];
    const role = message.role === 'system' ? 'developer' : message.role;
    const content: Item[] = typeof message.content === 'string'
      ? [{ type: role === 'assistant' ? 'output_text' : 'input_text', text: message.content }]
      : Array.isArray(message.content) ? message.content.map((part: Item) => {
        if (part.type === 'text') return { type: 'input_text', text: part.text };
        if (part.type === 'image_url' && object(part.image_url)) return { type: 'input_image', image_url: part.image_url.url, detail: part.image_url.detail ?? 'auto' };
        throw new Error('RESPONSES_UNSUPPORTED_INPUT');
      }) : [];
    const items: Item[] = content.length ? [{ type: 'message', role, content }] : [];
    if (Array.isArray(message.tool_calls)) for (const call of message.tool_calls) {
      items.push({ type: 'function_call', namespace: 'mewa', call_id: call.id, name: call.function.name, arguments: call.function.arguments });
    }
    return items;
  });
}

export function buildResponsesRequest(options: {
  model: string; messages: ModelMessage[]; tools: AgentToolDefinition[];
  toolChoice: string; reasoningEffort?: string; outputMaxTokens: number; chatgptPlan: boolean;
}) {
  const functions = options.tools.map(tool => ({ type: 'function', ...tool.function, strict: false }));
  return {
    model: options.model, input: responsesInput(options.messages), store: false, stream: true,
    include: ['reasoning.encrypted_content'],
    tools: functions.length ? [{ type: 'namespace', name: 'mewa', description: 'Mewa conversation and authorized workspace tools.', tools: functions }] : [],
    tool_choice: options.toolChoice, parallel_tool_calls: false,
    ...(explicitShortCache(options.model, options.chatgptPlan) ? { prompt_cache_options: { mode: 'implicit', ttl: '30m' } } : {}),
    ...(options.reasoningEffort ? { reasoning: { effort: options.reasoningEffort } } : {}),
    // SIWC rejects max_output_tokens. Local timeout/cancellation and stream
    // bounds remain active, but must not be described as a provider token cap.
    ...(!options.chatgptPlan ? { max_output_tokens: options.outputMaxTokens } : {}),
  };
}

/** Classify terminal failures before accepting any partial text or tool calls. */
function responsesFailure(event: Item, usage: unknown, requestId: string | null, sawRefusal = false): CompletionStreamError {
  const response = object(event.response) ? event.response : {};
  const error = object(response.error) ? response.error : object(event.error) ? event.error : { code: event.code };
  const code = typeof error.code === 'string' ? error.code : '';
  const type = typeof error.type === 'string' ? error.type : '';
  const reason = response.incomplete_details?.reason;
  const diagnostics = { eventType: event.type, upstreamCode: code, upstreamType: type,
    incompleteReason: reason, responseStatus: response.status, requestId: requestId ?? undefined };
  const failure = (category: string) => new CompletionStreamError(category, usage, diagnostics);
  const hasRefusal = Array.isArray(response.output) && response.output.some((item: Item) =>
    item?.type === 'message' && Array.isArray(item.content) && item.content.some((part: Item) => part?.type === 'refusal'));
  const signals = [code, type, typeof reason === 'string' ? reason : ''].map(value => value.toLowerCase());
  if (sawRefusal || hasRefusal || signals.some(value => /(?:content_filter|content_policy|safety|refusal|bio_policy|misalignment_policy|policy_violation|moderation_blocked|content_blocked)/.test(value)))
    return failure('MODEL_RESPONSES_REFUSAL');
  if (code === 'subscription_sharing_usage_limit_exceeded') return failure('CHATGPT_PLAN_LIMIT_EXCEEDED');
  if (signals.some(value => /(?:insufficient_quota|spend_limit|usage_limit|billing|budget|quota_exceeded)/.test(value)))
    return failure('MODEL_UPSTREAM_LIMIT');
  if (event.type === 'response.cancelled' || response.status === 'cancelled' || signals.some(value => /^(?:cancelled|canceled|steered)$/.test(value)))
    return failure('MODEL_RESPONSES_CANCELLED');
  if (signals.some(value => /^(?:invalid_|unsupported_|validation_|context_length|data_residency|image_|empty_image|failed_to_download_image|model_not_found|not_found|permission_denied|authentication_error)/.test(value)))
    return failure('MODEL_INVALID_REQUEST');
  if (reason === 'max_output_tokens' || reason === 'max_messages') return failure('MODEL_OUTPUT_TRUNCATED');
  // A failed stream with a missing/new code is still an upstream failure.
  // Incomplete responses with an unknown reason retain a distinct stop state.
  if (event.type === 'response.incomplete' || response.status === 'incomplete')
    return failure('MODEL_RESPONSES_INCOMPLETE');
  return failure('MODEL_UPSTREAM_UNAVAILABLE');
}

function completedResponse(value: unknown, argumentLimit: number, requestId: string | null): CompletionResponse {
  if (!object(value)) throw new CompletionStreamError('MODEL_RESPONSES_INVALID');
  if (['failed', 'incomplete', 'cancelled'].includes(value.status))
    throw responsesFailure({ type: 'response.completed', response: value }, value.usage, requestId);
  if (!Array.isArray(value.output) || value.status !== 'completed') throw new CompletionStreamError('MODEL_RESPONSES_INVALID');
  const fail = (code: string): never => { throw new CompletionStreamError(code, value.usage); };
  let content = '';
  const calls: Item[] = [], ids = new Set<string>();
  for (const item of value.output) {
    if (!object(item)) fail('MODEL_RESPONSES_INVALID_ITEM');
    if (item.type === 'reasoning') continue; // Kept encrypted for continuation; never displayed.
    if (item.type === 'message') {
      if (item.role !== 'assistant' || item.status && item.status !== 'completed' || !Array.isArray(item.content)) fail('MODEL_RESPONSES_INVALID_MESSAGE');
      for (const part of item.content) {
        if (part.type === 'refusal') fail('MODEL_RESPONSES_REFUSAL');
        if (part.type !== 'output_text' || typeof part.text !== 'string') fail('MODEL_RESPONSES_INVALID_CONTENT');
        content += part.text;
      }
    } else if (item.type === 'function_call') {
      if (item.namespace !== undefined && item.namespace !== 'mewa' ||
          typeof item.call_id !== 'string' || !item.call_id || item.call_id.length > 200 || ids.has(item.call_id) ||
          typeof item.name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(item.name) ||
          typeof item.arguments !== 'string' || item.arguments.length > argumentLimit ||
          item.status && item.status !== 'completed') fail('MODEL_INVALID_TOOL_CALL');
      ids.add(item.call_id);
      calls.push({ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } });
    } else fail('MODEL_RESPONSES_UNSUPPORTED_OUTPUT');
  }
  if (calls.length > 8) fail('MODEL_INVALID_TOOL_BATCH');
  if (content.length > 8000) fail('MODEL_SSE_CONTENT_TOO_LARGE');
  return { usage: value.usage, responsesOutput: value.output,
    choices: [{ finish_reason: calls.length ? 'tool_calls' : 'stop', message: { content, ...(calls.length ? { tool_calls: calls } : {}) } }] };
}

/** Require the terminal completed event before executing tools or committing
 * output. Truncated streams and partial function arguments are never accepted. */
export async function readResponsesResponse(response: Response, options: StreamOptions): Promise<CompletionResponse> {
  if (!response.body) throw new CompletionStreamError('MODEL_BODY_MISSING');
  const reader = response.body.getReader(), decoder = new TextDecoder('utf8', { fatal: true });
  let buffer = '', bytes = 0, text = '', usage: unknown, result: CompletionResponse | undefined, sawTools = false, sawRefusal = false;
  const addedItems = new Map<number, string>(), doneItems = new Map<number, Item>();
  let data: string[] = [];
  const limit = Math.min(options.maxBytes ?? 8 * 1024 * 1024, 8 * 1024 * 1024);
  const argumentLimit = options.toolArgumentLimit ?? 256 * 1024;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  const event = async () => {
    const raw = data.join('\n'); data = [];
    if (!raw || raw === '[DONE]') return;
    let value: Item;
    try { value = JSON.parse(raw); } catch { throw new CompletionStreamError('MODEL_SSE_INVALID_JSON', usage); }
    if (!object(value) || typeof value.type !== 'string') throw new CompletionStreamError('MODEL_RESPONSES_INVALID_EVENT', usage);
    if (value.response?.usage) usage = value.response.usage;
    if (value.type === 'response.refusal.delta' || value.type === 'response.refusal.done'
      || Array.isArray(value.item?.content) && value.item.content.some((part: Item) => part?.type === 'refusal')) sawRefusal = true;
    if (value.type === 'error' || value.type === 'response.failed' || value.type === 'response.incomplete' || value.type === 'response.cancelled') {
      throw responsesFailure(value, usage, response.headers.get('x-request-id'), sawRefusal);
    }
    if (value.type === 'response.output_item.added' && value.item?.type === 'function_call' && !sawTools) {
      sawTools = true; await abortable(Promise.resolve(options.onTools?.()), options.signal);
    }
    if (value.type === 'response.output_item.added' || value.type === 'response.output_item.done') {
      const index = value.output_index, item = value.item;
      if (!Number.isSafeInteger(index) || index < 0 || index > 32 || !object(item) || typeof item.id !== 'string') throw new CompletionStreamError('MODEL_RESPONSES_INVALID_ITEM', usage);
      if (value.type === 'response.output_item.added') {
        if (addedItems.has(index)) throw new CompletionStreamError('MODEL_RESPONSES_DUPLICATE_ITEM', usage);
        addedItems.set(index, item.id);
      } else {
        if (doneItems.has(index) || addedItems.has(index) && addedItems.get(index) !== item.id) throw new CompletionStreamError('MODEL_RESPONSES_INVALID_ITEM', usage);
        doneItems.set(index, item);
      }
    }
    if (value.type === 'response.output_text.delta') {
      if (typeof value.delta !== 'string') throw new CompletionStreamError('MODEL_SSE_INVALID_CONTENT', usage);
      text += value.delta;
      if (text.length > 8000) throw new CompletionStreamError('MODEL_SSE_CONTENT_TOO_LARGE', usage);
      if (!sawTools) await abortable(Promise.resolve(options.onContent?.(text)), options.signal);
    }
    if (value.type === 'response.completed') {
      let completed = value.response;
      // SIWC may send output=[] on the terminal receipt; completed output is
      // then carried by output_item.done events, not by deltas or partial items.
      if (object(completed) && completed.status === 'completed' && Array.isArray(completed.output) && !completed.output.length && (doneItems.size || addedItems.size)) {
        const indices = [...doneItems.keys()].sort((a,b) => a-b);
        if ([...addedItems.keys()].some(i => !doneItems.has(i)) || indices.some((n,i) => n !== i)) throw new CompletionStreamError('MODEL_SSE_INCOMPLETE', usage);
        completed = { ...completed, output: indices.map(i => doneItems.get(i)) };
      }
      if (sawRefusal) throw new CompletionStreamError('MODEL_RESPONSES_REFUSAL', usage,
        { eventType: value.type, requestId: response.headers.get('x-request-id') ?? undefined });
      result = completedResponse(completed, argumentLimit, response.headers.get('x-request-id'));
    }
  };
  const lines = async (ending = false) => {
    while (!result) {
      const match = /\r\n|\r|\n/.exec(buffer);
      if (!match || !ending && match[0] === '\r' && match.index === buffer.length - 1) break;
      const line = buffer.slice(0, match.index); buffer = buffer.slice(match.index + match[0].length);
      if (!line) await event();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
  };
  options.signal.addEventListener('abort', cancel, { once: true });
  try {
    options.signal.throwIfAborted();
    // The official SIWC gateway can omit Content-Type while returning valid
    // Responses SSE. Still require framed events and response.completed below;
    // never interpret an unframed JSON response as a successful completion.
    const contentType = response.headers.get('content-type');
    if (contentType && !contentType.toLowerCase().includes('text/event-stream')) throw new CompletionStreamError('MODEL_RESPONSES_STREAM_REQUIRED');
    while (!result) {
      options.signal.throwIfAborted();
      const chunk = await reader.read();
      options.signal.throwIfAborted();
      if (chunk.done) break;
      if (chunk.value.byteLength) options.onActivity?.();
      bytes += chunk.value.byteLength;
      if (bytes > limit) throw new CompletionStreamError('MODEL_BODY_TOO_LARGE', usage);
      buffer += decoder.decode(chunk.value, { stream: true });
      await lines();
    }
    if (!result) {
      buffer += decoder.decode(); await lines(true);
      if (buffer.startsWith('data:')) data.push(buffer.slice(5).replace(/^ /, ''));
      await event();
    }
    options.signal.throwIfAborted();
    if (!result) throw new CompletionStreamError('MODEL_SSE_INCOMPLETE', usage);
    return result;
  } catch (error) {
    if (options.signal.aborted) throw new CompletionStreamError('MODEL_STREAM_ABORTED', usage);
    if (error instanceof CompletionStreamError) throw error;
    throw new CompletionStreamError('MODEL_STREAM_INTERRUPTED', usage);
  } finally {
    options.signal.removeEventListener('abort', cancel); cancel();
    try { reader.releaseLock(); } catch { /* Reader cancellation is already pending. */ }
  }
}
