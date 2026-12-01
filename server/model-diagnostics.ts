/** Bounded machine-readable fields suitable for server diagnostics. */
export interface ModelFailureDiagnostics {
  eventType?: string;
  upstreamCode?: string;
  upstreamType?: string;
  incompleteReason?: string;
  responseStatus?: string;
  requestId?: string;
}

export function modelFailureDiagnostics(value: ModelFailureDiagnostics = {}): ModelFailureDiagnostics {
  const result: ModelFailureDiagnostics = {};
  for (const key of ['eventType', 'upstreamCode', 'upstreamType', 'incompleteReason', 'responseStatus', 'requestId'] as const) {
    const item = value[key];
    const limit = key === 'requestId' ? 160 : 96;
    if (typeof item === 'string' && item.length <= limit && /^[a-zA-Z0-9_.-]+$/.test(item)
      && !/^(?:sk-|bearer)/i.test(item)) result[key] = item;
  }
  return result;
}
