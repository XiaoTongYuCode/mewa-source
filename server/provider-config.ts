import type { ProviderConfig } from './provider.js';

const presets = {
  openai: { baseUrl: 'https://api.openai.com/v1', protocol: 'responses' },
  deepseek: { baseUrl: 'https://api.deepseek.com', protocol: 'chat-completions' },
} as const;

const text = (value: string | undefined) => value?.trim() || undefined;

function configFromEnv(env: NodeJS.ProcessEnv, prefix: string): ProviderConfig {
  const get = (name: string) => text(env[`${prefix}${name}`]);
  const provider = get('PROVIDER');
  if (provider && !['openai', 'deepseek', 'compatible'].includes(provider)) {
    throw new Error(`Invalid ${prefix}PROVIDER; use openai, deepseek or compatible`);
  }
  const preset = provider === 'openai' || provider === 'deepseek' ? presets[provider] : undefined;
  const baseUrl = get('BASE_URL') ?? preset?.baseUrl;
  // Global vendor credentials may only go to that vendor's official origin.
  // Custom gateways require an explicit, scoped API_KEY, even with a preset.
  let vendorKey: string | undefined;
  try {
    const url = new URL(baseUrl ?? '');
    if (!url.username && !url.password) {
      if (url.origin === 'https://api.openai.com' && (!provider || provider === 'openai')) vendorKey = text(env.OPENAI_API_KEY);
      if (url.origin === 'https://api.deepseek.com' && (!provider || provider === 'deepseek')) vendorKey = text(env.DEEPSEEK_API_KEY);
    }
  } catch { /* Missing or invalid endpoints remain unconfigured. */ }
  const authMode = get('AUTH_MODE') as ProviderConfig['authMode'];
  const profileName = prefix === 'MEWA_AI_' ? 'MEWA_CHATGPT_PLAN_PROFILE' : 'MEWA_PROACTIVE_CHATGPT_PLAN_PROFILE';
  const config: ProviderConfig = {
    protocol: (get('PROTOCOL') ?? preset?.protocol) as ProviderConfig['protocol'],
    authMode,
    chatgptPlanProfile: text(env[profileName]),
    baseUrl,
    apiKey: authMode === 'chatgpt-plan' ? undefined : get('API_KEY') ?? vendorKey,
    model: get('MODEL'),
    timeoutMs: get('TIMEOUT_MS') ? Number(get('TIMEOUT_MS')) : undefined,
    outputMaxTokens: get('OUTPUT_MAX_TOKENS') ? Number(get('OUTPUT_MAX_TOKENS')) : undefined,
    reasoningEffort: get('REASONING_EFFORT'),
    contextWindowTokens: Number(get('CONTEXT_WINDOW_TOKENS')) || undefined,
    contextInputTokens: Number(get('CONTEXT_INPUT_TOKENS')) || undefined,
  };
  try {
    if (baseUrl && new URL(baseUrl).origin === 'https://api.openai.com') {
      config.proxyUrl = text(env.MEWA_OPENAI_PROXY_URL);
      config.proxySecret = text(env.MEWA_OPENAI_PROXY_SECRET);
    }
  } catch { /* Invalid endpoints cannot acquire relay credentials. */ }
  return config;
}

function withFallback(config: ProviderConfig, env: NodeJS.ProcessEnv, prefix: string): ProviderConfig {
  if (text(env[`${prefix}FALLBACK_PROVIDER`])) {
    const fallback = configFromEnv(env, `${prefix}FALLBACK_`);
    if (!fallback.baseUrl || !fallback.apiKey || !fallback.model) throw new Error(`Incomplete ${prefix}FALLBACK configuration`);
    config.fallback = fallback;
  }
  config.fallbackAfterMs = Number(text(env[`${prefix}FALLBACK_AFTER_MS`])) || undefined;
  config.fallbackCooldownMs = Number(text(env[`${prefix}FALLBACK_COOLDOWN_MS`])) || undefined;
  return config;
}

export function chatProviderConfig(env: NodeJS.ProcessEnv = process.env): ProviderConfig {
  return withFallback(configFromEnv(env, 'MEWA_AI_'), env, 'MEWA_AI_');
}

/** Model-only overrides share the chat connection. An explicit provider, URL or
 * authentication mode defines an independent connection, without chat secrets. */
export function proactiveProviderConfig(chat: ProviderConfig, env: NodeJS.ProcessEnv = process.env): ProviderConfig {
  const prefix = 'MEWA_PROACTIVE_AI_';
  const configured = Object.keys(env).some(key => key.startsWith(prefix) && text(env[key]))
    || !!text(env.MEWA_PROACTIVE_CHATGPT_PLAN_PROFILE);
  if (!configured) return chat;
  const independent = ['PROVIDER', 'BASE_URL', 'AUTH_MODE'].some(name => text(env[`${prefix}${name}`]));
  const overrides = configFromEnv(env, prefix);
  const config = independent ? overrides : {
    ...chat,
    ...Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined)),
  };
  if (!config.model || ((!config.baseUrl || !config.apiKey) && config.authMode !== 'chatgpt-plan')) {
    throw new Error('Incomplete MEWA_PROACTIVE_AI configuration: set a model, base URL/provider and credentials');
  }
  return withFallback(config, env, prefix);
}
