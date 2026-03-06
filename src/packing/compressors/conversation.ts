import { fetchWithTimeout } from "../../lib/http";
import { contentHash } from "../../lib/utils";
import type {
  AppConfig,
  ChatCompletionRequest,
  Recap,
  RuntimeHeaders,
  SessionState
} from "../../types";
import { TokenCounter } from "../tokenCounter";

type ConversationRecapInput = {
  sourceText: string;
  turnsStart: number;
  turnsEnd: number;
  originalTokens: number;
  requestBody: ChatCompletionRequest;
  session: SessionState;
  appConfig: AppConfig;
  runtimeHeaders: RuntimeHeaders;
  fetchImpl: typeof fetch;
  tokenCounter: TokenCounter;
};

function formatRecapTemplate(template: string, start: number, end: number): string {
  return template.replace("{start}", String(start)).replace("{end}", String(end));
}

function heuristicSummary(sourceText: string, targetTokens: number): string {
  const charLimit = Math.max(160, targetTokens * 4);
  const lines = sourceText
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .map((line) => {
      const sentence = line.split(/(?<=[.!?])\s+/)[0] ?? line;
      return sentence.length > 180 ? `${sentence.slice(0, 177)}...` : sentence;
    });

  let combined = lines.join(" | ");
  if (combined.length > charLimit) {
    combined = `${combined.slice(0, Math.max(0, charLimit - 3)).trimEnd()}...`;
  }
  return combined;
}

async function llmSummary(input: ConversationRecapInput, targetTokens: number): Promise<string | null> {
  const model =
    input.appConfig.packer.strategies.conversation.model_override ??
    (typeof input.requestBody.model === "string" ? input.requestBody.model : null);

  if (!model) {
    return null;
  }

  const headers = new Headers({
    "content-type": "application/json"
  });

  if (input.appConfig.forward_auth && input.runtimeHeaders.authorization) {
    headers.set("authorization", input.runtimeHeaders.authorization);
  } else if (input.appConfig.upstream_auth_token) {
    headers.set("authorization", `Bearer ${input.appConfig.upstream_auth_token}`);
  }

  if (input.runtimeHeaders.agentId) {
    headers.set("x-agent-id", input.runtimeHeaders.agentId);
  }

  const prompt = [
    "Summarize the following conversation turns into a brief recap.",
    "Preserve:",
    "- All decisions made and their rationale",
    "- Current task state (what is done, what is next)",
    "- File paths, function names, and technical details mentioned",
    "- Any user preferences or instructions expressed",
    "",
    `Keep it under ${targetTokens} tokens.`,
    "Be dense and omit filler."
  ].join("\n");

  const response = await fetchWithTimeout(
    input.fetchImpl,
    input.appConfig.upstream_url,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: Math.max(64, targetTokens),
        stream: false,
        messages: [
          { role: "system", content: prompt },
          { role: "user", content: input.sourceText }
        ]
      })
    },
    input.appConfig.upstream_timeout_ms
  );

  if (!response.ok) {
    return null;
  }

  const payload = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };

  return payload.choices?.[0]?.message?.content?.trim() ?? null;
}

export async function buildConversationRecap(input: ConversationRecapInput): Promise<{
  content: string;
  recap: Recap;
} | null> {
  const sourceHash = contentHash(input.sourceText);
  const existing = input.session.recaps.find((recap) => recap.sourceHash === sourceHash);
  if (existing) {
    return {
      content: existing.content,
      recap: existing
    };
  }

  const targetTokens = Math.max(
    64,
    Math.floor(
      input.originalTokens * input.appConfig.packer.strategies.conversation.target_compression_ratio
    )
  );

  let summary: string | null = null;
  if (input.appConfig.packer.strategies.conversation.method === "llm") {
    try {
      summary = await llmSummary(input, targetTokens);
    } catch {
      summary = null;
    }
  }

  if (!summary) {
    summary = heuristicSummary(input.sourceText, targetTokens);
  }

  const prefix = formatRecapTemplate(
    input.appConfig.packer.strategies.conversation.recap_prefix,
    input.turnsStart,
    input.turnsEnd
  );
  const content = `${prefix}\n${summary}\n${input.appConfig.packer.strategies.conversation.recap_suffix}`;
  const compressedTokens = input.tokenCounter.countText(content);
  if (compressedTokens >= input.originalTokens) {
    return null;
  }

  const recap: Recap = {
    id: `recap_${sourceHash.slice(0, 12)}`,
    turnsStart: input.turnsStart,
    turnsEnd: input.turnsEnd,
    sourceHash,
    originalTokens: input.originalTokens,
    compressedTokens,
    content,
    createdAt: new Date()
  };

  input.session.recaps.push(recap);
  return {
    content,
    recap
  };
}
