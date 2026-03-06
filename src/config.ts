import fs from "node:fs";
import path from "node:path";
import type { AppConfig, ContextPackerConfig } from "./types";

export const DEFAULT_CONFIG_PATH = "config.json";

export const DEFAULT_PACKER_CONFIG: ContextPackerConfig = {
  mode: "hybrid",
  token_budget: 24000,
  session_ttl_minutes: 120,
  priorities: {
    system: 100,
    memory: 95,
    anchor: 90,
    conversation_recent: 80,
    file_active: 70,
    tool_output_recent: 65,
    conversation_old: 40,
    file_stale: 30,
    tool_output_old: 20,
    error_log: 15
  },
  classification: {
    recent_conversation_turns: 6,
    recent_tool_turns: 2,
    active_file_lookback_turns: 3
  },
  strategies: {
    conversation: {
      method: "llm",
      model_override: null,
      target_compression_ratio: 0.25,
      min_turns_before_compress: 6,
      preserve_last_n_turns: 6,
      recap_prefix: "[📦 Context Packer — Conversation recap, turns {start}-{end}]",
      recap_suffix: "[End recap]"
    },
    file: {
      method: "heuristic",
      active_file_strategy: "smart_chunk",
      stale_file_strategy: "signatures_only",
      keep_comments: true,
      keep_types: true,
      max_array_items: 3,
      generic_head_lines: 20,
      generic_tail_lines: 10
    },
    tool_output: {
      method: "heuristic",
      recent_turns: 2,
      old_max_lines: 5,
      dedupe_errors: true,
      search_results_compact: true
    },
    error_log: {
      method: "heuristic",
      dedupe_by: "message_and_top_frames",
      top_frames: 3,
      keep_latest_full: true,
      old_format: "[Error: {message} — {count}x, last turn {turn}]"
    },
    memory: {
      method: "heuristic",
      preserve_header_lines: 2,
      trim_from_end: true
    },
    system: {
      method: "heuristic",
      keep_paragraphs: 6
    }
  },
  token_counting: {
    method: "tiktoken",
    encoding: "cl100k_base",
    overhead_buffer_tokens: 500,
    per_message_overhead: 4
  }
};

function toBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) {
    return fallback;
  }

  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function toPositiveInteger(value: string | undefined, fallback: number, envName: string): number {
  if (value === undefined) {
    return fallback;
  }

  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${envName} must be a positive integer`);
  }

  return parsed;
}

function deepMerge<T>(base: T, overrides: Partial<T>): T {
  if (Array.isArray(base) || Array.isArray(overrides)) {
    return (overrides ?? base) as T;
  }

  if (typeof base !== "object" || base === null || typeof overrides !== "object" || overrides === null) {
    return (overrides ?? base) as T;
  }

  const merged: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(overrides as Record<string, unknown>)) {
    if (value === undefined) {
      continue;
    }

    merged[key] = deepMerge(merged[key] as never, value as never);
  }

  return merged as T;
}

export function resolveConfigPath(rootDir: string, explicitPath?: string): string {
  return path.resolve(rootDir, explicitPath ?? DEFAULT_CONFIG_PATH);
}

export function loadPackerConfig(rootDir: string, explicitPath?: string): ContextPackerConfig {
  const configPath = resolveConfigPath(rootDir, explicitPath);
  if (!fs.existsSync(configPath)) {
    return DEFAULT_PACKER_CONFIG;
  }

  const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Partial<ContextPackerConfig>;
  return deepMerge(DEFAULT_PACKER_CONFIG, raw);
}

export function savePackerConfig(rootDir: string, config: ContextPackerConfig, explicitPath?: string): string {
  const configPath = resolveConfigPath(rootDir, explicitPath);
  const directory = path.dirname(configPath);
  fs.mkdirSync(directory, { recursive: true });

  const tempPath = `${configPath}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  fs.renameSync(tempPath, configPath);

  return configPath;
}

export function loadConfig(env: NodeJS.ProcessEnv, rootDir = process.cwd()): AppConfig {
  const upstreamUrl = env.UPSTREAM_URL;
  const adminKey = env.PACKER_ADMIN_KEY;
  const apiKey = env.PACKER_API_KEY ?? null;
  const configPath = env.CONFIG_PATH ?? DEFAULT_CONFIG_PATH;

  if (!upstreamUrl) {
    throw new Error("Missing UPSTREAM_URL");
  }
  if (!adminKey) {
    throw new Error("Missing PACKER_ADMIN_KEY");
  }

  const requireProxyAuth = toBoolean(env.REQUIRE_PROXY_AUTH, Boolean(apiKey));
  if (requireProxyAuth && !apiKey) {
    throw new Error("PACKER_API_KEY is required when REQUIRE_PROXY_AUTH is enabled");
  }

  return {
    port: toPositiveInteger(env.PORT, 8070, "PORT"),
    upstream_url: upstreamUrl,
    upstream_timeout_ms: toPositiveInteger(env.UPSTREAM_TIMEOUT_MS, 30000, "UPSTREAM_TIMEOUT_MS"),
    admin_key: adminKey,
    api_key: apiKey,
    require_proxy_auth: requireProxyAuth,
    forward_auth: toBoolean(env.FORWARD_AUTH, true),
    upstream_auth_token: env.UPSTREAM_AUTH_TOKEN ?? null,
    config_path: resolveConfigPath(rootDir, configPath),
    packer: loadPackerConfig(rootDir, configPath)
  };
}
