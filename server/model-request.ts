import { setTimeout as delay } from 'node:timers/promises';
import { modelFailureDiagnostics, type ModelFailureDiagnostics } from './model-diagnostics.js';

/** Only these local fields may enter logs; never log upstream bodies or errors. */
export class ModelRequestError extends Error {
  attempts = 1;
  readonly diagnostics: ModelFailureDiagnostics;
  constructor(
    readonly code: string,
    readonly retryable = false,
    readonly status?: number,
    readonly retryAfterMs = 0,
    diagnostics?: ModelFailureDiagnostics,
  ) {
    super('这次回复没能完成，请稍后再试');
    this.name = 'ModelRequestError';
    this.diagnostics = modelFailureDiagnostics(diagnostics);
  }
}

export function retryAfterMs(value: string | null): number {
  if (!value) return 0;
  const seconds = Number(value);
  return Math.min(2_147_483_647, Math.max(0, Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now())) || 0;
}

/** Retry only the current model request, retaining all previous tool receipts. */
export async function retryModelRequest<T>(
  request: (signal: AbortSignal, responseActivity: () => void) => Promise<T>,
  options: { signal: AbortSignal; onRetry(error: ModelRequestError, attempt: number): void | Promise<void>; attemptTimeoutMs?: number; maxAttempts?: number },
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    options.signal.throwIfAborted();
    const timeout = new AbortController();
    const signal = AbortSignal.any([options.signal, timeout.signal]);
    let timer: ReturnType<typeof setTimeout>;
    // Renew only on actual response bytes/headers. Healthy streaming can run
    // indefinitely; a silent physical request can still retry independently.
    const responseActivity = () => {
      clearTimeout(timer);
      timer = setTimeout(() => timeout.abort(new DOMException('Model response stalled', 'TimeoutError')), options.attemptTimeoutMs ?? 45_000);
      timer.unref();
    };
    responseActivity();
    try { return await request(signal, responseActivity); }
    catch (cause) {
      options.signal.throwIfAborted();
      const error = timeout.signal.aborted ? new ModelRequestError('MODEL_REQUEST_TIMEOUT', true) : cause;
      if (!(error instanceof ModelRequestError)) throw error;
      error.attempts = attempt;
      if (!error.retryable || attempt >= (options.maxAttempts ?? 3)) throw error;
      await options.onRetry(error, attempt);
      // Respect Retry-After; explicit cancellation interrupts this wait.
      try { await delay(Math.max(300 * 2 ** (attempt - 1), error.retryAfterMs), undefined, { signal: options.signal }); }
      finally { options.signal.throwIfAborted(); }
    } finally { clearTimeout(timer!); }
  }
}

/** Availability failures only; never reroute invalid input, refusals, budgets or cancellation. */
export function canFailOverModel(error: unknown): boolean {
  return error instanceof ModelRequestError && (
    error.code === 'MODEL_HTTP_ERROR' && [401, 403, 408, 429, 500, 502, 503, 504].includes(error.status ?? 0)
    || ['MODEL_NETWORK_ERROR', 'MODEL_REQUEST_TIMEOUT', 'MODEL_UPSTREAM_UNAVAILABLE', 'MODEL_STREAM_INTERRUPTED', 'MODEL_SSE_INCOMPLETE', 'MODEL_SSE_INCOMPLETE_FRAME', 'MODEL_BODY_MISSING', 'MODEL_OUTPUT_TRUNCATED'].includes(error.code)
  );
}

export function replyFailureMessage(error: unknown): string {
  if (error instanceof ModelRequestError) {
    if (error.code === 'CHATGPT_PLAN_LIMIT_EXCEEDED') return 'ChatGPT 套餐或 Mewa 应用额度已达上限，请查看 ChatGPT 设置中的使用情况。未切换至 API 美元计费。';
    const retry = error.attempts > 1 ? '已自动重试，但仍未恢复。' : '';
    if (error.code === 'MODEL_REQUEST_TIMEOUT') return `模型服务长时间没有返回内容，${retry || '暂时无法完成回复。'}已经完成的操作已保留。`;
    if (error.code === 'MODEL_OUTPUT_TRUNCATED') return '模型输出达到长度上限，本次回复未完整生成。已经完成的操作已保留。';
    if (error.code === 'MODEL_RESPONSES_REFUSAL') return '模型未能处理这次请求，请调整内容后再试。已经完成的操作已保留。';
    if (error.code === 'MODEL_INVALID_REQUEST') return '模型服务无法接受本次请求，请调整内容或附件后再试。已经完成的操作已保留。';
    if (error.code === 'MODEL_UPSTREAM_LIMIT') return '模型服务的额度或访问限制暂时阻止了本次回复，请稍后再试。';
    if (error.code === 'MODEL_RESPONSES_CANCELLED') return '这次模型响应已中止，已经完成的操作已保留。';
    if (error.code === 'MODEL_RESPONSES_FAILED' || error.code === 'MODEL_RESPONSES_INCOMPLETE') return '模型服务未完成本次回复，已经完成的操作已保留。';
    if (error.status === 401 || error.status === 403) return '模型服务的访问配置异常，暂时无法完成回复。';
    if (error.status === 429) return `模型服务当前繁忙，${retry || '暂时无法完成回复。'}`;
    if (error.retryable) return `模型服务连接暂时中断，${retry || '这次未能完成回复。'}`;
    return '模型返回的结果格式异常，未能完成本次回复。已经完成的操作已保留。';
  }
  if (error instanceof DOMException && ['TimeoutError', 'AbortError'].includes(error.name))
    return '这次执行已中断，已经完成的操作已保留。';
  return '处理这次请求时遇到内部错误，未能完成回复。已经完成的操作已保留。';
}
