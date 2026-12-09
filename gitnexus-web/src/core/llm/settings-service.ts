/**
 * Settings Service
 *
 * Handles localStorage persistence for LLM provider settings.
 * All API keys are stored locally - never sent to any server except the LLM provider.
 */

import { getModelPricing } from './pricing';
import {
  LLMSettings,
  DEFAULT_LLM_SETTINGS,
  DEFAULT_AGENT_CONFIG,
  DEFAULT_MAX_ITERATIONS,
  MIN_MAX_ITERATIONS,
  MAX_MAX_ITERATIONS,
  DEFAULT_TOKEN_BUDGET,
  AgentConfig,
  LLMProvider,
  OpenAIConfig,
  AzureOpenAIConfig,
  GeminiConfig,
  AnthropicConfig,
  OllamaConfig,
  OpenRouterConfig,
  MiniMaxConfig,
  GLMConfig,
  DeepSeekConfig,
  ProviderConfig,
  MINIMAX_MODEL_IDS,
} from './types';
import { DEFAULT_OPENROUTER_BASE_URL, DEFAULT_OLLAMA_BASE_URL } from '../../config/ui-constants';
import { resilientFetch } from 'gitnexus-shared';

const STORAGE_KEY = 'gitnexus-llm-settings';

const mergeMiniMaxSettings = (
  stored?: LLMSettings['minimax'],
): NonNullable<LLMSettings['minimax']> => {
  const merged = {
    ...DEFAULT_LLM_SETTINGS.minimax,
    ...stored,
  };

  if (!(MINIMAX_MODEL_IDS as readonly string[]).includes(merged.model ?? '')) {
    return {
      ...merged,
      model: DEFAULT_LLM_SETTINGS.minimax?.model,
      thinkingMode: DEFAULT_LLM_SETTINGS.minimax?.thinkingMode,
    };
  }

  return merged;
};

export const normalizeMaxIterations = (value?: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < MIN_MAX_ITERATIONS) {
    return DEFAULT_MAX_ITERATIONS;
  }
  return Math.min(MAX_MAX_ITERATIONS, Math.floor(value));
};

export const normalizeTokenBudget = (value?: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_TOKEN_BUDGET;
  }
  return Math.max(1, Math.floor(value));
};

export const getAgentConfig = (settings?: Partial<LLMSettings> | null): AgentConfig => ({
  maxIterations: normalizeMaxIterations(settings?.agent?.maxIterations),
  tokenBudget: normalizeTokenBudget(settings?.agent?.tokenBudget),
});

export const getModelNameForSettings = (settings: LLMSettings): string => {
  switch (settings.activeProvider) {
    case 'openai':
      return settings.openai?.model ?? '';
    case 'azure-openai': {
      const deploymentName = settings.azureOpenAI?.deploymentName?.trim();
      const model = settings.azureOpenAI?.model?.trim();
      if (deploymentName && getModelPricing('azure-openai', deploymentName)) {
        return deploymentName;
      }
      return model || deploymentName || '';
    }
    case 'gemini':
      return settings.gemini?.model ?? '';
    case 'anthropic':
      return settings.anthropic?.model ?? '';
    case 'ollama':
      return settings.ollama?.model ?? '';
    case 'openrouter':
      return settings.openrouter?.model ?? '';
    case 'minimax':
      return settings.minimax?.model ?? '';
    case 'glm':
      return settings.glm?.model ?? '';
    case 'deepseek':
      return settings.deepseek?.model ?? '';
  }
};

// Former defaults that are saved in existing browsers and no longer served.
const RETIRED_GEMINI_DEFAULT = 'gemini-2.0-flash';
const RETIRED_ANTHROPIC_DEFAULT = 'claude-sonnet-4-20250514';

const replaceRetiredModel = <T extends { model?: string }>(
  settings: T,
  retired: string,
  replacement?: string,
): T => (settings.model === retired ? { ...settings, model: replacement } : settings);

const mergeWithDefaults = (parsed?: Partial<LLMSettings> | null): LLMSettings => ({
  ...DEFAULT_LLM_SETTINGS,
  ...parsed,
  agent: {
    maxIterations: normalizeMaxIterations(
      parsed?.agent?.maxIterations ?? DEFAULT_AGENT_CONFIG.maxIterations,
    ),
    tokenBudget: normalizeTokenBudget(
      parsed?.agent?.tokenBudget ?? DEFAULT_AGENT_CONFIG.tokenBudget,
    ),
  },
  openai: {
    ...DEFAULT_LLM_SETTINGS.openai,
    ...parsed?.openai,
  },
  azureOpenAI: {
    ...DEFAULT_LLM_SETTINGS.azureOpenAI,
    ...parsed?.azureOpenAI,
  },
  gemini: replaceRetiredModel(
    {
      ...DEFAULT_LLM_SETTINGS.gemini,
      ...parsed?.gemini,
    },
    RETIRED_GEMINI_DEFAULT,
    DEFAULT_LLM_SETTINGS.gemini?.model,
  ),
  anthropic: replaceRetiredModel(
    {
      ...DEFAULT_LLM_SETTINGS.anthropic,
      ...parsed?.anthropic,
    },
    RETIRED_ANTHROPIC_DEFAULT,
    DEFAULT_LLM_SETTINGS.anthropic?.model,
  ),
  ollama: {
    ...DEFAULT_LLM_SETTINGS.ollama,
    ...parsed?.ollama,
  },
  openrouter: {
    ...DEFAULT_LLM_SETTINGS.openrouter,
    ...parsed?.openrouter,
  },
  minimax: mergeMiniMaxSettings(parsed?.minimax),
  glm: {
    ...DEFAULT_LLM_SETTINGS.glm,
    ...parsed?.glm,
  },
  deepseek: {
    ...DEFAULT_LLM_SETTINGS.deepseek,
    ...parsed?.deepseek,
  },
});

const readSettings = (storage: Storage): Partial<LLMSettings> | null => {
  const raw = storage.getItem(STORAGE_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Partial<LLMSettings>;
  } catch (error) {
    console.warn('Failed to parse LLM settings:', error);
    return null;
  }
};

const writeSettings = (storage: Storage, settings: LLMSettings): void => {
  storage.setItem(STORAGE_KEY, JSON.stringify(settings));
};

/**
 * Load settings from sessionStorage (migrates legacy localStorage once).
 */
export const loadSettings = (): LLMSettings => {
  try {
    const sessionData = typeof sessionStorage !== 'undefined' ? readSettings(sessionStorage) : null;
    if (sessionData) {
      return mergeWithDefaults(sessionData);
    }

    const legacyData = typeof localStorage !== 'undefined' ? readSettings(localStorage) : null;
    if (legacyData) {
      const merged = mergeWithDefaults(legacyData);
      try {
        if (typeof sessionStorage !== 'undefined') {
          writeSettings(sessionStorage, merged);
        }
        if (typeof localStorage !== 'undefined') {
          localStorage.removeItem(STORAGE_KEY);
        }
      } catch (error) {
        console.warn('Failed to migrate legacy LLM settings to sessionStorage:', error);
      }
      return merged;
    }

    return DEFAULT_LLM_SETTINGS;
  } catch (error) {
    console.warn('Failed to load LLM settings:', error);
    return DEFAULT_LLM_SETTINGS;
  }
};

/**
 * Save settings to sessionStorage
 */
export const saveSettings = (settings: LLMSettings): void => {
  try {
    if (typeof sessionStorage !== 'undefined') {
      writeSettings(sessionStorage, settings);
    }
  } catch (error) {
    console.error('Failed to save LLM settings:', error);
  }
};

/**
 * Update a specific provider's settings
 */
export const updateProviderSettings = <T extends LLMProvider>(
  provider: T,
  updates: Partial<
    T extends 'openai'
      ? Partial<Omit<OpenAIConfig, 'provider'>>
      : T extends 'azure-openai'
        ? Partial<Omit<AzureOpenAIConfig, 'provider'>>
        : T extends 'gemini'
          ? Partial<Omit<GeminiConfig, 'provider'>>
          : T extends 'anthropic'
            ? Partial<Omit<AnthropicConfig, 'provider'>>
            : T extends 'ollama'
              ? Partial<Omit<OllamaConfig, 'provider'>>
              : T extends 'openrouter'
                ? Partial<Omit<OpenRouterConfig, 'provider'>>
                : T extends 'minimax'
                  ? Partial<Omit<MiniMaxConfig, 'provider'>>
                  : T extends 'glm'
                    ? Partial<Omit<GLMConfig, 'provider'>>
                    : T extends 'deepseek'
                      ? Partial<Omit<DeepSeekConfig, 'provider'>>
                      : never
  >,
): LLMSettings => {
  const current = loadSettings();

  // Avoid spreading unions like LLMSettings[keyof LLMSettings] (can be string/undefined)
  switch (provider) {
    case 'openai': {
      const updated: LLMSettings = {
        ...current,
        openai: {
          ...(current.openai ?? {}),
          ...(updates as Partial<Omit<OpenAIConfig, 'provider'>>),
        },
      };
      saveSettings(updated);
      return updated;
    }
    case 'azure-openai': {
      const updated: LLMSettings = {
        ...current,
        azureOpenAI: {
          ...(current.azureOpenAI ?? {}),
          ...(updates as Partial<Omit<AzureOpenAIConfig, 'provider'>>),
        },
      };
      saveSettings(updated);
      return updated;
    }
    case 'gemini': {
      const updated: LLMSettings = {
        ...current,
        gemini: {
          ...(current.gemini ?? {}),
          ...(updates as Partial<Omit<GeminiConfig, 'provider'>>),
        },
      };
      saveSettings(updated);
      return updated;
    }
    case 'anthropic': {
      const updated: LLMSettings = {
        ...current,
        anthropic: {
          ...(current.anthropic ?? {}),
          ...(updates as Partial<Omit<AnthropicConfig, 'provider'>>),
        },
      };
      saveSettings(updated);
      return updated;
    }
    case 'ollama': {
      const updated: LLMSettings = {
        ...current,
        ollama: {
          ...(current.ollama ?? {}),
          ...(updates as Partial<Omit<OllamaConfig, 'provider'>>),
        },
      };
      saveSettings(updated);
      return updated;
    }
    case 'openrouter': {
      const updated: LLMSettings = {
        ...current,
        openrouter: {
          ...(current.openrouter ?? {}),
          ...(updates as Partial<Omit<OpenRouterConfig, 'provider'>>),
        },
      };
      saveSettings(updated);
      return updated;
    }
    case 'minimax': {
      const updated: LLMSettings = {
        ...current,
        minimax: {
          ...(current.minimax ?? {}),
          ...(updates as Partial<Omit<MiniMaxConfig, 'provider'>>),
        },
      };
      saveSettings(updated);
      return updated;
    }
    case 'glm': {
      const updated: LLMSettings = {
        ...current,
        glm: {
          ...(current.glm ?? {}),
          ...(updates as Partial<Omit<GLMConfig, 'provider'>>),
        },
      };
      saveSettings(updated);
      return updated;
    }
    case 'deepseek': {
      const updated: LLMSettings = {
        ...current,
        deepseek: {
          ...(current.deepseek ?? {}),
          ...(updates as Partial<Omit<DeepSeekConfig, 'provider'>>),
        },
      };
      saveSettings(updated);
      return updated;
    }
    default: {
      // Should be unreachable due to T extends LLMProvider, but keep a safe fallback
      const updated: LLMSettings = { ...current };
      saveSettings(updated);
      return updated;
    }
  }
};

/**
 * Set the active provider
 */
export const setActiveProvider = (provider: LLMProvider): LLMSettings => {
  const current = loadSettings();
  const updated: LLMSettings = {
    ...current,
    activeProvider: provider,
  };
  saveSettings(updated);
  return updated;
};

/**
 * Get the current provider configuration
 */
type ProviderBuilder = (settings: LLMSettings) => ProviderConfig | null;

const providerBuilders: Record<LLMProvider, ProviderBuilder> = {
  openai: (settings) => {
    if (!settings.openai?.apiKey) return null;
    return { provider: 'openai', ...settings.openai } as OpenAIConfig;
  },
  'azure-openai': (settings) => {
    if (!settings.azureOpenAI?.apiKey || !settings.azureOpenAI?.endpoint) return null;
    return { provider: 'azure-openai', ...settings.azureOpenAI } as AzureOpenAIConfig;
  },
  gemini: (settings) => {
    if (!settings.gemini?.apiKey) return null;
    return { provider: 'gemini', ...settings.gemini } as GeminiConfig;
  },
  anthropic: (settings) => {
    if (!settings.anthropic?.apiKey) return null;
    return { provider: 'anthropic', ...settings.anthropic } as AnthropicConfig;
  },
  ollama: (settings) => {
    return {
      provider: 'ollama',
      ...settings.ollama,
      baseUrl: settings.ollama?.baseUrl ?? DEFAULT_OLLAMA_BASE_URL,
    } as OllamaConfig;
  },
  openrouter: (settings) => {
    if (!settings.openrouter?.apiKey || settings.openrouter.apiKey.trim() === '') return null;
    return {
      provider: 'openrouter',
      apiKey: settings.openrouter.apiKey,
      model: settings.openrouter.model || '',
      baseUrl: settings.openrouter.baseUrl || DEFAULT_OPENROUTER_BASE_URL,
      temperature: settings.openrouter.temperature,
      maxTokens: settings.openrouter.maxTokens,
    } as OpenRouterConfig;
  },
  minimax: (settings) => {
    if (!settings.minimax?.apiKey) return null;
    return { provider: 'minimax', ...settings.minimax } as MiniMaxConfig;
  },
  glm: (settings) => {
    if (!settings.glm?.apiKey) return null;
    return {
      provider: 'glm',
      apiKey: settings.glm.apiKey,
      model: settings.glm.model || 'GLM-5',
      baseUrl: settings.glm.baseUrl || 'https://api.z.ai/api/coding/paas/v4',
      temperature: settings.glm.temperature,
      maxTokens: settings.glm.maxTokens,
    } as GLMConfig;
  },
  deepseek: (settings) => {
    if (!settings.deepseek?.apiKey) return null;
    return { provider: 'deepseek', ...settings.deepseek } as DeepSeekConfig;
  },
};

export const getActiveProviderConfig = (): ProviderConfig | null => {
  const settings = loadSettings();
  const builder = providerBuilders[settings.activeProvider];
  return builder ? builder(settings) : null;
};

/**
 * Check if the active provider is properly configured
 */
export const isProviderConfigured = (): boolean => {
  return getActiveProviderConfig() !== null;
};

/**
 * Clear all settings (reset to defaults)
 */
export const clearSettings = (): void => {
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.removeItem(STORAGE_KEY);
    }
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(STORAGE_KEY);
    }
  } catch (error) {
    console.warn('Failed to clear LLM settings:', error);
  }
};

interface ProviderCapabilities {
  /** Provider requires hidden assistant/tool transcript replay across turns. */
  preserveAssistantTranscript: boolean;
}

const DEFAULT_PROVIDER_CAPABILITIES: ProviderCapabilities = {
  preserveAssistantTranscript: false,
};

const PROVIDER_CAPABILITIES: Partial<Record<LLMProvider, ProviderCapabilities>> = {
  deepseek: { preserveAssistantTranscript: true },
};

export const getProviderCapabilities = (provider: LLMProvider): ProviderCapabilities => ({
  ...DEFAULT_PROVIDER_CAPABILITIES,
  ...PROVIDER_CAPABILITIES[provider],
});

/**
 * Get display name for a provider
 */
export const getProviderDisplayName = (provider: LLMProvider): string => {
  switch (provider) {
    case 'openai':
      return 'OpenAI';
    case 'azure-openai':
      return 'Azure OpenAI';
    case 'gemini':
      return 'Google Gemini';
    case 'anthropic':
      return 'Anthropic';
    case 'ollama':
      return 'Ollama (Local)';
    case 'openrouter':
      return 'OpenRouter';
    case 'minimax':
      return 'MiniMax';
    case 'glm':
      return 'GLM (Z.AI)';
    case 'deepseek':
      return 'DeepSeek';
    default:
      return provider;
  }
};

/**
 * Get available models for a provider
 */
export const getAvailableModels = (provider: LLMProvider): string[] => {
  switch (provider) {
    case 'openai':
      return ['gpt-4.5-preview', 'gpt-4o', 'gpt-4o-mini', 'gpt-4-turbo', 'gpt-4', 'gpt-3.5-turbo'];
    case 'azure-openai':
      // Azure models depend on deployment, so we show common ones
      return ['gpt-4o', 'gpt-4o-mini', 'gpt-4-turbo', 'gpt-4', 'gpt-35-turbo'];
    case 'gemini':
      return ['gemini-3.6-flash', 'gemini-3.8-flash'];
    case 'anthropic':
      return ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-4-5'];
    case 'ollama':
      return ['llama3.2', 'llama3.1', 'mistral', 'codellama', 'deepseek-coder'];
    case 'minimax':
      return [...MINIMAX_MODEL_IDS];
    case 'glm':
      return ['GLM-5', 'GLM-5-Turbo', 'GLM-4.7', 'GLM-4.5'];
    case 'deepseek':
      return ['deepseek-v4-flash', 'deepseek-v4-pro', 'deepseek-chat', 'deepseek-reasoner'];
    default:
      return [];
  }
};

/**
 * Fetch available models from OpenRouter API
 */
export const fetchOpenRouterModels = async (): Promise<Array<{ id: string; name: string }>> => {
  try {
    const response = await resilientFetch(`${DEFAULT_OPENROUTER_BASE_URL}/models`, undefined, {
      breakerKey: 'openrouter-models',
      retry: { maxAttempts: 2, baseDelayMs: 500, capDelayMs: 2_000 },
    });
    if (!response.ok) throw new Error('Failed to fetch models');
    const data = await response.json();
    return data.data.map((model: any) => ({
      id: model.id,
      name: model.name || model.id,
    }));
  } catch (error) {
    console.error('Error fetching OpenRouter models:', error);
    return [];
  }
};
