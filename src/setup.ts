import fs from "node:fs";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import {
  DEFAULT_PACKER_CONFIG,
  loadPackerConfig,
  resolveConfigPath,
  savePackerConfig
} from "./config";
import type { ContextPackerConfig, ContextPackerMode } from "./types";

export type SetupOptions = {
  rootDir?: string;
  defaults?: boolean;
  headless?: boolean;
  force?: boolean;
  mode?: ContextPackerMode;
  tokenBudget?: number;
};

export type SetupResult = {
  config: ContextPackerConfig;
  configPath: string;
};

async function askSelect<T extends string>(
  rl: readline.Interface,
  label: string,
  choices: readonly T[],
  fallback: T
): Promise<T> {
  const answer = (await rl.question(`${label} (${choices.join("/")}) [${fallback}]: `)).trim().toLowerCase();
  return (choices.find((choice) => choice === answer) ?? fallback) as T;
}

async function askNumber(
  rl: readline.Interface,
  label: string,
  fallback: number
): Promise<number> {
  const answer = (await rl.question(`${label} [${fallback}]: `)).trim();
  if (!answer) {
    return fallback;
  }

  const parsed = Number(answer);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return fallback;
  }

  return parsed;
}

async function askBoolean(
  rl: readline.Interface,
  label: string,
  fallback: boolean
): Promise<boolean> {
  const answer = (await rl.question(`${label} [${fallback ? "Y/n" : "y/N"}]: `)).trim().toLowerCase();
  if (!answer) {
    return fallback;
  }

  return answer === "y" || answer === "yes";
}

function buildConfigFromFlags(options: SetupOptions): ContextPackerConfig {
  return {
    ...DEFAULT_PACKER_CONFIG,
    mode: options.mode ?? DEFAULT_PACKER_CONFIG.mode,
    token_budget: options.tokenBudget ?? DEFAULT_PACKER_CONFIG.token_budget
  };
}

async function buildInteractiveConfig(): Promise<ContextPackerConfig> {
  const rl = readline.createInterface({ input, output });
  try {
    const mode = await askSelect(rl, "Packing mode", ["auto", "manual", "hybrid"], "hybrid");
    const tokenBudget = await askNumber(rl, "Context token budget", DEFAULT_PACKER_CONFIG.token_budget);
    const preserveRecent = await askNumber(
      rl,
      "Recent conversation turns to keep full",
      DEFAULT_PACKER_CONFIG.classification.recent_conversation_turns
    );
    const enableLlmSummaries = await askBoolean(rl, "Use LLM conversation summaries when available", true);

    return {
      ...DEFAULT_PACKER_CONFIG,
      mode,
      token_budget: tokenBudget,
      classification: {
        ...DEFAULT_PACKER_CONFIG.classification,
        recent_conversation_turns: preserveRecent
      },
      strategies: {
        ...DEFAULT_PACKER_CONFIG.strategies,
        conversation: {
          ...DEFAULT_PACKER_CONFIG.strategies.conversation,
          method: enableLlmSummaries ? "llm" : "heuristic"
        }
      }
    };
  } finally {
    rl.close();
  }
}

export async function runSetup(options: SetupOptions = {}): Promise<SetupResult> {
  const rootDir = options.rootDir ?? process.cwd();
  const configPath = resolveConfigPath(rootDir);

  if (
    fs.existsSync(configPath) &&
    !(options.defaults || options.headless || options.force)
  ) {
    const rl = readline.createInterface({ input, output });
    try {
      const keepExisting = await askBoolean(rl, "Existing config detected. Keep it", true);
      if (keepExisting) {
        return {
          config: loadPackerConfig(rootDir),
          configPath
        };
      }
    } finally {
      rl.close();
    }
  }

  const config =
    options.defaults || options.headless
      ? buildConfigFromFlags(options)
      : await buildInteractiveConfig();

  return {
    config,
    configPath: savePackerConfig(rootDir, config)
  };
}
