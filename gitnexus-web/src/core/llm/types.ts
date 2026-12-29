/**
 * LLM Provider Types
 *
 * Type definitions for multi-provider LLM support.
 * Supports OpenAI, Azure OpenAI, Gemini, Anthropic, Ollama, OpenRouter, MiniMax, GLM, and DeepSeek.
 */

/**
 * Supported LLM providers
 */
import { DEFAULT_OLLAMA_BASE_URL, DEFAULT_OPENROUTER_BASE_URL } from '../../config/ui-constants';
export type LLMProvider =
  | 'openai'
  | 'azure-openai'
  | 'gemini'
  | 'anthropic'
  | 'ollama'
  | 'openrouter'
  | 'minimax'
  | 'glm'
  | 'deepseek';

export const MINIMAX_ANTHROPIC_BASE_URLS = {
  global_en: 'https://api.minimax.io/anthropic',
  cn_zh: 'https://api.minimaxi.com/anthropic',
} as const;

export const MINIMAX_DOCS_ROOTS = {
  global_en: 'https://platform.minimax.io/docs',
  cn_zh: 'https://platform.minimaxi.com/docs',
} as const;

export const MINIMAX_MODEL_IDS = ['MiniMax-M3', 'MiniMax-M2.7'] as const;

export type MiniMaxModelId = (typeof MINIMAX_MODEL_IDS)[number];
export type MiniMaxThinkingMode = 'adaptive' | 'disabled' | 'always_on';
export type MiniMaxInputModality = 'text' | 'image' | 'video';

export interface MiniMaxModelCapabilities {
  contextWindow: number;
  inputModalities: readonly MiniMaxInputModality[];
  thinkingModes: readonly MiniMaxThinkingMode[];
}

export const MINIMAX_MODEL_CAPABILITIES: Record<MiniMaxModelId, MiniMaxModelCapabilities> = {
  'MiniMax-M3': {
    contextWindow: 1_000_000,
    inputModalities: ['text', 'image', 'video'],
    thinkingModes: ['adaptive', 'disabled'],
  },
  'MiniMax-M2.7': {
    contextWindow: 204_800,
    inputModalities: ['text'],
    thinkingModes: ['always_on'],
  },
};

export const getMiniMaxModelCapabilities = (model: string): MiniMaxModelCapabilities | undefined =>
  MINIMAX_MODEL_CAPABILITIES[model as MiniMaxModelId];

export type MiniMaxMediaDetail = 'low' | 'default' | 'high';

export type MiniMaxMediaSource =
  | {
      type: 'url';
      url: string;
      detail?: MiniMaxMediaDetail;
      fps?: number;
      max_long_side_pixel?: number;
    }
  | {
      type: 'base64';
      media_type: string;
      data: string;
      detail?: MiniMaxMediaDetail;
      fps?: number;
      max_long_side_pixel?: number;
    };

export type AgentUserContent =
  | string
  | Array<
      | { type: 'text'; text: string }
      | { type: 'image'; source: MiniMaxMediaSource }
      | { type: 'video'; source: MiniMaxMediaSource }
    >;

/**
 * Base configuration shared by all providers
 */
export interface BaseProviderConfig {
  provider: LLMProvider;
  model: string;
  temperature?: number;
  maxTokens?: number;
}

/**
 * OpenAI specific configuration
 */
export interface OpenAIConfig extends BaseProviderConfig {
  provider: 'openai';
  apiKey: string;
  model: string; // e.g., 'gpt-4o', 'gpt-4o-mini', 'gpt-4-turbo'
  baseUrl?: string; // optional, for custom endpoints or proxies
}

/**
 * Azure OpenAI specific configuration
 */
export interface AzureOpenAIConfig extends BaseProviderConfig {
  provider: 'azure-openai';
  apiKey: string;
  endpoint: string; // e.g., https://your-resource.openai.azure.com
  deploymentName: string;
  apiVersion?: string; // defaults to '2024-08-01-preview'
}

/**
 * Google Gemini specific configuration
 */
export interface GeminiConfig extends BaseProviderConfig {
  provider: 'gemini';
  apiKey: string;
  model: string; // e.g., 'gemini-3.6-flash', 'gemini-3.8-flash'
}

/**
 * Anthropic (Claude) configuration
 */
export interface AnthropicConfig extends BaseProviderConfig {
  provider: 'anthropic';
  apiKey: string;
  model: string; // e.g., 'claude-sonnet-5-5', 'claude-haiku-4-5'
}

/**
 * Ollama configuration (for future use)
 */
export interface OllamaConfig extends BaseProviderConfig {
  provider: 'ollama';
  baseUrl?: string; // defaults to http://localhost:11434
  model: string;
}

/**
 * OpenRouter configuration
 */
export interface OpenRouterConfig extends BaseProviderConfig {
  provider: 'openrouter';
  apiKey: string;
  model: string; // e.g., 'anthropic/claude-3.5-sonnet', 'openai/gpt-4-turbo'
  baseUrl?: string; // defaults to https://openrouter.ai/api/v1
}

/**
 * MiniMax configuration (Anthropic-compatible API)
 */
export interface MiniMaxConfig extends BaseProviderConfig {
  provider: 'minimax';
  apiKey: string;
  model: string;
  baseUrl?: string;
  thinkingMode?: MiniMaxThinkingMode;
}

/**
 * GLM (Z.AI) configuration — OpenAI-compatible API
 */
export interface GLMConfig extends BaseProviderConfig {
  provider: 'glm';
  apiKey: string;
  model: string; // e.g., 'GLM-4.7', 'GLM-4.5', 'GLM-4.5-Air', 'GLM-5'
  baseUrl?: string; // defaults to https://api.z.ai/api/coding/paas/v4
}

/**
 * DeepSeek configuration — OpenAI-compatible API
 */
export interface DeepSeekConfig extends BaseProviderConfig {
  provider: 'deepseek';
  apiKey: string;
  model: string; // e.g., 'deepseek-v4-flash', 'deepseek-v4-pro'
}

/**
 * Union type for all provider configurations
 */
export type ProviderConfig =
  | OpenAIConfig
  | AzureOpenAIConfig
  | GeminiConfig
  | AnthropicConfig
  | OllamaConfig
  | OpenRouterConfig
  | MiniMaxConfig
  | GLMConfig
  | DeepSeekConfig;

export const DEFAULT_MAX_ITERATIONS = 8;
export const MIN_MAX_ITERATIONS = 1;
export const MAX_MAX_ITERATIONS = 50;
export const DEFAULT_TOKEN_BUDGET = 0; // 0 = unlimited

/**
 * Runtime safety limits for Graph RAG agent execution
 */
export interface AgentConfig {
  /** Maximum ReAct tool/reasoning iterations per question (default: 8) */
  maxIterations: number;
  /** Maximum cumulative tokens allowed per question; 0 means unlimited (default: 0) */
  tokenBudget: number;
}

export const DEFAULT_AGENT_CONFIG: AgentConfig = {
  maxIterations: DEFAULT_MAX_ITERATIONS,
  tokenBudget: DEFAULT_TOKEN_BUDGET,
};

/**
 * Cumulative token counts reported by an LLM provider
 */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

/**
 * Stored settings (what goes to localStorage / sessionStorage)
 */
export interface LLMSettings {
  activeProvider: LLMProvider;
  /**
   * Provider settings are persisted to localStorage and may be partially configured.
   * We validate required fields at runtime before creating a ProviderConfig.
   */
  openai?: Partial<Omit<OpenAIConfig, 'provider'>>;
  azureOpenAI?: Partial<Omit<AzureOpenAIConfig, 'provider'>>;
  gemini?: Partial<Omit<GeminiConfig, 'provider'>>;
  anthropic?: Partial<Omit<AnthropicConfig, 'provider'>>;
  ollama?: Partial<Omit<OllamaConfig, 'provider'>>;
  openrouter?: Partial<Omit<OpenRouterConfig, 'provider'>>;
  minimax?: Partial<Omit<MiniMaxConfig, 'provider'>>;
  glm?: Partial<Omit<GLMConfig, 'provider'>>;
  deepseek?: Partial<Omit<DeepSeekConfig, 'provider'>>;

  // Agent execution limits & budget
  agent?: Partial<AgentConfig>;

  // Intelligent Clustering Settings
  intelligentClustering: boolean;
  hasSeenClusteringPrompt: boolean;
  useSameModelForClustering: boolean;
  clusteringProvider?: Partial<ProviderConfig>; // Optional specific config for clustering
}

/**
 * Default LLM settings
 */
export const DEFAULT_LLM_SETTINGS: LLMSettings = {
  activeProvider: 'gemini',
  agent: { ...DEFAULT_AGENT_CONFIG },
  intelligentClustering: false,
  hasSeenClusteringPrompt: false,
  useSameModelForClustering: true,
  openai: {
    apiKey: '',
    model: 'gpt-4o',
    temperature: 0.1,
  },
  gemini: {
    apiKey: '',
    model: 'gemini-3.6-flash',
    temperature: 0.1,
  },
  azureOpenAI: {
    apiKey: '',
    endpoint: '',
    deploymentName: '',
    model: 'gpt-4o',
    apiVersion: '2024-08-01-preview',
    temperature: 0.1,
  },
  anthropic: {
    apiKey: '',
    model: 'claude-sonnet-5-5',
    temperature: 0.1,
  },
  ollama: {
    baseUrl: DEFAULT_OLLAMA_BASE_URL,
    model: 'llama3.2',
    temperature: 0.1,
  },
  openrouter: {
    apiKey: '',
    model: '',
    baseUrl: DEFAULT_OPENROUTER_BASE_URL,
    temperature: 0.1,
  },
  minimax: {
    apiKey: '',
    model: MINIMAX_MODEL_IDS[0],
    baseUrl: MINIMAX_ANTHROPIC_BASE_URLS.global_en,
    thinkingMode: 'adaptive',
    temperature: 0.1,
  },
  glm: {
    apiKey: '',
    model: 'GLM-5',
    baseUrl: 'https://api.z.ai/api/coding/paas/v4',
    temperature: 0.1,
  },
  deepseek: {
    apiKey: '',
    model: 'deepseek-v4-flash',
    temperature: 0.1,
  },
};

/**
 * A single step in the agent's execution (reasoning or tool call)
 * Steps are rendered in order to show the agent's thought process
 */
export interface MessageStep {
  id: string;
  type: 'reasoning' | 'tool_call' | 'content';
  /** For reasoning/content steps */
  content?: string;
  /** For tool_call steps */
  toolCall?: ToolCallInfo;
}

/**
 * Chat message for agent interaction
 */
export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'tool';
  content: string;
  /** Hidden raw transcript for reconstructing future agent turns */
  historyMessages?: AgentHistoryMessage[];
  /** @deprecated Use steps instead for proper ordering */
  toolCalls?: ToolCallInfo[];
  /** Ordered steps: reasoning, tool calls, and final content interleaved */
  steps?: MessageStep[];
  /** Cumulative token usage reported for this response turn */
  tokenUsage?: TokenUsage;
  /** Estimated USD cost for this response turn (null if pricing unknown, 0 for local models) */
  estimatedCostUsd?: number | null;
  /** True when one or more completed model steps omitted usage metadata. */
  usageIncomplete?: boolean;
  toolCallId?: string;
  timestamp: number;
}

/**
 * Tool call information for UI display
 */
export interface ToolCallInfo {
  id: string;
  name: string;
  args: Record<string, unknown>;
  result?: string;
  status: 'pending' | 'running' | 'completed' | 'error' | 'stopped';
}

/**
 * Minimal tool-call payload needed to reconstruct prior assistant turns.
 */
export interface AgentToolCall {
  id?: string;
  name: string;
  args: Record<string, unknown>;
  type: 'tool_call';
}

/**
 * Hidden per-turn transcript we keep so providers like DeepSeek can replay
 * the original assistant/tool exchange on later user turns.
 */
export type AgentHistoryMessage =
  | {
      role: 'assistant';
      content: string;
      reasoningContent?: string;
      toolCalls?: AgentToolCall[];
    }
  | {
      role: 'tool';
      content: string;
      toolCallId: string;
      name?: string;
    };

/**
 * Streaming chunk from agent (discriminated union).
 * Each variant carries only its relevant fields, enabling exhaustive switch handling.
 */
export type AgentStreamChunk =
  | { type: 'reasoning'; reasoning: string }
  | { type: 'tool_call'; toolCall: ToolCallInfo }
  | { type: 'tool_result'; toolCall: ToolCallInfo }
  | { type: 'content'; content: string }
  | { type: 'usage'; usage: TokenUsage }
  | {
      type: 'budget_exceeded';
      reason: 'token_budget' | 'max_iterations';
      limit: number;
      usage: TokenUsage;
    }
  | { type: 'error'; error: string }
  | {
      type: 'done';
      historyMessages?: AgentHistoryMessage[];
      usage?: TokenUsage;
      /** Set when a nonzero tokenBudget was configured but the provider omitted token usage metadata. */
      usageUnavailable?: boolean;
      /** Set when any completed model step omitted usage metadata. */
      usageIncomplete?: boolean;
    }
  | { type: 'cancelled' };

/**
 * A single step in the agent's execution
 * Used for displaying the agent's thought process
 */
export interface AgentStep {
  id: string;
  type: 'reasoning' | 'tool_call' | 'answer';
  /** For reasoning steps */
  content?: string;
  /** For tool_call steps */
  toolCall?: ToolCallInfo;
  /** Timestamp */
  timestamp: number;
}

/**
 * Graph schema information for LLM context
 */
export const GRAPH_SCHEMA_DESCRIPTION = `
LADYBUG GRAPH DATABASE SCHEMA (Multi-Table):

NODE TABLES:
1. File - Source files
   - id: STRING (primary key)
   - name: STRING
   - filePath: STRING
   - content: STRING

2. Folder - Directories
   - id: STRING (primary key)
   - name: STRING
   - filePath: STRING

3. Function - Function definitions
   - id: STRING (primary key)
   - name: STRING
   - filePath: STRING
   - startLine: INT64
   - endLine: INT64
   - content: STRING

4. Class - Class definitions
   - id: STRING (primary key)
   - name: STRING
   - filePath: STRING
   - startLine: INT64
   - endLine: INT64
   - content: STRING

5. Interface - Interface/Type definitions
   - id: STRING (primary key)
   - name: STRING
   - filePath: STRING
   - startLine: INT64
   - endLine: INT64
   - content: STRING

6. Method - Class methods
   - id: STRING (primary key)
   - name: STRING
   - filePath: STRING
   - startLine: INT64
   - endLine: INT64
   - content: STRING

7. CodeElement - Other code elements (fallback)
   - id: STRING (primary key)
   - name: STRING
   - filePath: STRING
   - startLine: INT64
   - endLine: INT64
   - content: STRING

8. CodeEmbedding - Vector embeddings (separate for efficiency)
   - nodeId: STRING (primary key)
   - embedding: FLOAT[384]

RELATIONSHIP TABLE:
CodeRelation - Single table with 'type' property connecting all node tables
  - type: STRING (values: CONTAINS, DEFINES, IMPORTS, CALLS)

Connection patterns:
- CONTAINS: Folder->Folder, Folder->File
- DEFINES: File->Function, File->Class, File->Interface, File->Method, File->CodeElement
- IMPORTS: File->File
- CALLS: File->Function, File->Method, Function->Function, Function->Method

QUERY PATTERNS:

1. Find all functions:
   MATCH (f:Function) RETURN f.name, f.filePath LIMIT 10

2. Find what a file defines:
   MATCH (f:File)-[:CodeRelation {type: 'DEFINES'}]->(fn:Function)
   WHERE f.name = 'utils.ts'
   RETURN fn.name

3. Find function callers:
   MATCH (caller:File)-[:CodeRelation {type: 'CALLS'}]->(fn:Function {name: 'myFunction'})
   RETURN caller.name, caller.filePath

4. Find imports:
   MATCH (f:File {name: 'main.ts'})-[:CodeRelation {type: 'IMPORTS'}]->(imported:File)
   RETURN imported.name

5. Find files that import a specific file:
   MATCH (f:File)-[:CodeRelation {type: 'IMPORTS'}]->(target:File {name: 'utils.ts'})
   RETURN f.name, f.filePath

6. SEMANTIC SEARCH (embeddings in separate table - MUST JOIN):
   CALL QUERY_VECTOR_INDEX('CodeEmbedding', 'code_embedding_idx', $queryVector, 10)
   YIELD node AS emb, distance
   WITH emb, distance
   WHERE distance < 0.4
   MATCH (n:Function {id: emb.nodeId})
   RETURN n.name, n.filePath, distance
   ORDER BY distance

7. Search across all code types (use UNION or separate queries):
   MATCH (f:Function) WHERE f.name CONTAINS 'auth' RETURN f.id, f.name, 'Function' AS type
   UNION ALL
   MATCH (c:Class) WHERE c.name CONTAINS 'auth' RETURN c.id, c.name, 'Class' AS type

8. Folder structure:
   MATCH (parent:Folder)-[:CodeRelation {type: 'CONTAINS'}]->(child)
   WHERE parent.name = 'src'
   RETURN child.name, labels(child)[0] AS type

9. Get all connections for a node:
   MATCH (f:File {name: 'index.ts'})-[r:CodeRelation]-(m)
   RETURN m.name, r.type

TOOLING NOTE (for execute_vector_cypher):
- Write Cypher containing {{QUERY_VECTOR}} where the vector should go.
- The tool will replace {{QUERY_VECTOR}} with CAST([..] AS FLOAT[384]).

NOTES:
- Use proper table names: File, Folder, Function, Class, Interface, Method, CodeElement
- Use CodeRelation with type property: [:CodeRelation {type: 'DEFINES'}]
- For vector search, join CodeEmbedding.nodeId to the appropriate table's id
- Use LIMIT to avoid returning too many results
`;
