/** Mewa deliberately keeps private reasoning out of its portable chat history.
 * DeepSeek Flash now defaults to thinking and rejects later tool turns without
 * reasoning_content, including when failing over from another provider. Select
 * its supported non-thinking mode explicitly rather than depending on defaults.
 * Never send this vendor extension to unrelated compatible endpoints.
 */
export function chatCompletionOptions(baseUrl: string, model: string, reasoningEffort?: string) {
  const deepseek = new URL(baseUrl).origin === 'https://api.deepseek.com'
    && /^deepseek-(?:flash|(?:v4(?:\.\d+)?-)?(?:flash|pro))(?:-|$)/.test(model);
  return deepseek ? { thinking: { type: 'disabled' as const } }
    : reasoningEffort ? { reasoning_effort: reasoningEffort } : {};
}
