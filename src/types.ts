export type ContextPackerMode = "auto" | "manual" | "hybrid";

export type ContentType =
  | "system"
  | "memory"
  | "anchor"
  | "conversation_recent"
  | "file_active"
  | "tool_output_recent"
  | "conversation_old"
  | "file_stale"
  | "tool_output_old"
  | "error_log";

export type ConversationStrategyConfig = {
  method: "llm" | "heuristic";
  model_override: string | null;
  target_compression_ratio: number;
  min_turns_before_compress: number;
  preserve_last_n_turns: number;
  recap_prefix: string;
  recap_suffix: string;
};

export type FileStrategyConfig = {
  method: "heuristic";
  active_file_strategy: "smart_chunk" | "signatures_only";
  stale_file_strategy: "signatures_only" | "generic";
  keep_comments: boolean;
  keep_types: boolean;
  max_array_items: number;
  generic_head_lines: number;
  generic_tail_lines: number;
};

export type ToolOutputStrategyConfig = {
  method: "heuristic";
  recent_turns: number;
  old_max_lines: number;
  dedupe_errors: boolean;
  search_results_compact: boolean;
};

export type ErrorLogStrategyConfig = {
  method: "heuristic";
  dedupe_by: "message_and_top_frames";
  top_frames: number;
  keep_latest_full: boolean;
  old_format: string;
};

export type MemoryStrategyConfig = {
  method: "heuristic";
  preserve_header_lines: number;
  trim_from_end: boolean;
};

export type SystemStrategyConfig = {
  method: "heuristic";
  keep_paragraphs: number;
};

export type PriorityConfig = Record<ContentType, number>;

export type TokenCountingConfig = {
  method: "tiktoken";
  encoding: "cl100k_base";
  overhead_buffer_tokens: number;
  per_message_overhead: number;
};

export type ClassificationConfig = {
  recent_conversation_turns: number;
  recent_tool_turns: number;
  active_file_lookback_turns: number;
};

export type ContextPackerConfig = {
  mode: ContextPackerMode;
  token_budget: number;
  session_ttl_minutes: number;
  priorities: PriorityConfig;
  classification: ClassificationConfig;
  strategies: {
    conversation: ConversationStrategyConfig;
    file: FileStrategyConfig;
    tool_output: ToolOutputStrategyConfig;
    error_log: ErrorLogStrategyConfig;
    memory: MemoryStrategyConfig;
    system: SystemStrategyConfig;
  };
  token_counting: TokenCountingConfig;
};

export type AppConfig = {
  port: number;
  upstream_url: string;
  upstream_timeout_ms: number;
  admin_key: string;
  api_key: string | null;
  require_proxy_auth: boolean;
  forward_auth: boolean;
  upstream_auth_token: string | null;
  config_path: string;
  packer: ContextPackerConfig;
};

export type ChatMessage = {
  role: string;
  content: unknown;
  name?: string;
  tool_call_id?: string;
  [key: string]: unknown;
};

export type ChatCompletionRequest = {
  model?: string;
  messages?: ChatMessage[];
  stream?: boolean;
  [key: string]: unknown;
};

export type PinType =
  | "message_index"
  | "file"
  | "file_glob"
  | "last_n_turns"
  | "content_hash";

export type Pin = {
  id: string;
  type: PinType;
  pattern: string;
  createdAt: Date;
};

export type Recap = {
  id: string;
  turnsStart: number;
  turnsEnd: number;
  sourceHash: string;
  originalTokens: number;
  compressedTokens: number;
  content: string;
  createdAt: Date;
};

export type CompressedFileRecord = {
  originalTokens: number;
  compressedTokens: number;
  strategy: string;
  compressedAt: Date;
};

export type TokenHistoryEntry = {
  requestAt: Date;
  totalTokens: number;
  budgetUsed: number;
  compressionApplied: boolean;
};

export type ReferencedFileState = {
  lastReferencedTurn: number;
  referenceCount: number;
};

export type SessionState = {
  sessionId: string;
  createdAt: Date;
  lastActivityAt: Date;
  recaps: Recap[];
  compressedFiles: Map<string, CompressedFileRecord>;
  pins: Pin[];
  tokenHistory: TokenHistoryEntry[];
  referencedFiles: Map<string, ReferencedFileState>;
  currentTurn: number;
  lastRequestMessages: ChatMessage[] | null;
  lastPackedMessages: ChatMessage[] | null;
  lastTokensIn: number;
  lastTokensOut: number;
  lastWarning: string | null;
};

export type GlobalStats = {
  requests: number;
  compressions: number;
  warnings: number;
  tokens_in: number;
  tokens_out: number;
  tokens_saved: number;
};

export type RuntimeHeaders = {
  authorization: string | null;
  agentId: string | null;
  sessionId: string;
};

export type MessagePart = {
  id: string;
  messageIndex: number;
  partIndex: number;
  role: string;
  content: string;
  originalContent: unknown;
  originalMessage: ChatMessage;
  contentType: ContentType;
  priority: number;
  tokenCount: number;
  compressible: boolean;
  removed: boolean;
  split: boolean;
  preserveOriginal: boolean;
  metadata: {
    filePath: string | null;
    pinned: boolean;
    alreadyCompressed: boolean;
    isNonText: boolean;
    errorHash: string | null;
    sourceHash: string | null;
    messageHash: string;
  };
};

export type PackingOptions = {
  budgetOverride: number | null;
  bypass: boolean;
  forceCompression: boolean;
};

export type PackedResult = {
  messages: ChatMessage[];
  tokensIn: number;
  tokensOut: number;
  compressed: boolean;
  warning: string | null;
  recapCount: number;
  effectiveBudget: number;
};
