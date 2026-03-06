import {
  parsePositiveInteger,
  shouldForceCompressionFromConversation,
  toTextContent
} from "../lib/utils";
import type {
  AppConfig,
  ChatCompletionRequest,
  ChatMessage,
  MessagePart,
  PackedResult,
  PackingOptions,
  RuntimeHeaders,
  SessionState
} from "../types";
import { classifyMessages } from "./classifier";
import { buildConversationRecap } from "./compressors/conversation";
import { extractErrorMessage, formatCompressedError } from "./compressors/errorLog";
import { compressFilePart } from "./compressors/file";
import { compressMemoryBlock, compressSystemBlock } from "./compressors/special";
import { compressToolOutput } from "./compressors/toolOutput";
import { TokenCounter } from "./tokenCounter";

type CompressionCandidate = {
  priority: number;
  order: number;
  apply: () => Promise<boolean>;
};

function cloneMessages(messages: ChatMessage[]): ChatMessage[] {
  return structuredClone(messages);
}

export class ContextPackingEngine {
  readonly tokenCounter: TokenCounter;
  private readonly maxTokenHistoryEntries = 200;

  constructor(
    private readonly appConfig: AppConfig,
    private readonly fetchImpl: typeof fetch
  ) {
    this.tokenCounter = new TokenCounter(appConfig.packer.token_counting);
  }

  private effectiveBudget(messageCount: number, override: number | null): number {
    const configured = override ?? this.appConfig.packer.token_budget;
    return Math.max(
      0,
      configured -
        this.appConfig.packer.token_counting.overhead_buffer_tokens -
        messageCount * this.appConfig.packer.token_counting.per_message_overhead
    );
  }

  private budgetUsage(totalTokens: number, effectiveBudget: number): number {
    if (effectiveBudget <= 0) {
      return totalTokens > 0 ? 100 : 0;
    }

    return Number(((totalTokens / effectiveBudget) * 100).toFixed(2));
  }

  private recordTokenHistory(
    session: SessionState,
    totalTokens: number,
    effectiveBudget: number,
    compressionApplied: boolean
  ): void {
    session.tokenHistory.push({
      requestAt: new Date(),
      totalTokens,
      budgetUsed: this.budgetUsage(totalTokens, effectiveBudget),
      compressionApplied
    });

    if (session.tokenHistory.length > this.maxTokenHistoryEntries) {
      session.tokenHistory.splice(0, session.tokenHistory.length - this.maxTokenHistoryEntries);
    }
  }

  private assembleMessages(parts: MessagePart[], originalMessages: ChatMessage[]): ChatMessage[] {
    const byIndex = new Map<number, MessagePart[]>();
    for (const part of parts) {
      if (part.removed) {
        continue;
      }
      const group = byIndex.get(part.messageIndex) ?? [];
      group.push(part);
      byIndex.set(part.messageIndex, group);
    }

    const output: ChatMessage[] = [];
    for (let index = 0; index < originalMessages.length; index += 1) {
      const partsForMessage = byIndex.get(index);
      if (!partsForMessage || partsForMessage.length === 0) {
        continue;
      }

      const ordered = [...partsForMessage].sort((left, right) => left.partIndex - right.partIndex);
      if (
        ordered.length === 1 &&
        ordered[0].preserveOriginal &&
        !ordered[0].split &&
        !ordered[0].removed
      ) {
        output.push(structuredClone(originalMessages[index]));
        continue;
      }

      const content = ordered
        .map((part) => part.content.trim())
        .filter(Boolean)
        .join("\n\n");
      if (!content) {
        continue;
      }

      const message = structuredClone(originalMessages[index]);
      message.content = content;
      output.push(message);
    }

    return output;
  }

  private applyPartContent(part: MessagePart, content: string): boolean {
    if (!content.trim() || content.trim() === part.content.trim()) {
      return false;
    }

    part.content = content;
    part.tokenCount = this.tokenCounter.countText(content);
    part.compressible = false;
    part.preserveOriginal = false;
    part.metadata.alreadyCompressed = true;
    return true;
  }

  private buildCandidates(
    parts: MessagePart[],
    requestBody: ChatCompletionRequest,
    session: SessionState,
    runtimeHeaders: RuntimeHeaders,
    forceCompression: boolean,
    recentReferenceText: string,
    referencedSymbols: Set<string>
  ): CompressionCandidate[] {
    const candidates: CompressionCandidate[] = [];
    let order = 0;

    const conversationSegments: MessagePart[][] = [];
    let currentSegment: MessagePart[] = [];
    for (const part of parts) {
      if (
        !part.removed &&
        part.contentType === "conversation_old" &&
        part.compressible &&
        (currentSegment.length === 0 ||
          currentSegment[currentSegment.length - 1].messageIndex + 1 === part.messageIndex)
      ) {
        currentSegment.push(part);
        continue;
      }

      if (currentSegment.length > 0) {
        conversationSegments.push(currentSegment);
      }
      currentSegment = !part.removed && part.contentType === "conversation_old" && part.compressible ? [part] : [];
    }
    if (currentSegment.length > 0) {
      conversationSegments.push(currentSegment);
    }

    for (const segment of conversationSegments) {
      if (
        segment.length < this.appConfig.packer.strategies.conversation.min_turns_before_compress &&
        !forceCompression
      ) {
        continue;
      }

      candidates.push({
        priority: this.appConfig.packer.priorities.conversation_old,
        order: order++,
        apply: async () => {
          const activeParts = segment.filter((part) => !part.removed && part.compressible);
          if (activeParts.length === 0) {
            return false;
          }

          const sourceText = activeParts
            .map((part) => `${part.role}: ${toTextContent(part.content).trim()}`)
            .join("\n");
          const originalTokens = activeParts.reduce((sum, part) => sum + part.tokenCount, 0);
          const recap = await buildConversationRecap({
            sourceText,
            turnsStart: activeParts[0].messageIndex + 1,
            turnsEnd: activeParts[activeParts.length - 1].messageIndex + 1,
            originalTokens,
            requestBody,
            session,
            appConfig: this.appConfig,
            runtimeHeaders,
            fetchImpl: this.fetchImpl,
            tokenCounter: this.tokenCounter
          });

          if (!recap) {
            return false;
          }

          const changed = this.applyPartContent(activeParts[0], recap.content);
          for (let index = 1; index < activeParts.length; index += 1) {
            activeParts[index].removed = true;
          }
          return changed;
        }
      });
    }

    const errorGroups = new Map<string, MessagePart[]>();
    for (const part of parts) {
      if (part.contentType !== "error_log" || !part.compressible || !part.metadata.errorHash) {
        continue;
      }
      const group = errorGroups.get(part.metadata.errorHash) ?? [];
      group.push(part);
      errorGroups.set(part.metadata.errorHash, group);
    }

    for (const group of errorGroups.values()) {
      candidates.push({
        priority: this.appConfig.packer.priorities.error_log,
        order: order++,
        apply: async () => {
          const activeParts = group.filter((part) => !part.removed);
          if (activeParts.length === 0) {
            return false;
          }

          const latest = activeParts[activeParts.length - 1];
          const message = extractErrorMessage(latest.content);
          const summary = formatCompressedError(
            message,
            activeParts.length,
            latest.messageIndex + 1,
            this.appConfig.packer.strategies.error_log
          );

          if (activeParts.length === 1) {
            return this.applyPartContent(latest, summary);
          }

          const changed = this.applyPartContent(activeParts[0], summary);
          for (let index = 1; index < activeParts.length - 1; index += 1) {
            activeParts[index].removed = true;
          }
          latest.compressible = false;
          return changed;
        }
      });
    }

    for (const part of parts) {
      if (part.contentType === "tool_output_old" && part.compressible) {
        candidates.push({
          priority: part.priority,
          order: order++,
          apply: async () => {
            const compressed = compressToolOutput(
              part.content,
              this.appConfig.packer.strategies.tool_output
            );
            return compressed ? this.applyPartContent(part, compressed) : false;
          }
        });
      }

      if ((part.contentType === "file_active" || part.contentType === "file_stale") && part.compressible) {
        candidates.push({
          priority: part.priority,
          order: order++,
          apply: async () => {
            const compressed = compressFilePart(
              part,
              this.appConfig.packer.strategies.file,
              recentReferenceText,
              referencedSymbols
            );
            if (!compressed) {
              return false;
            }

            if (part.metadata.filePath) {
              session.compressedFiles.set(part.metadata.filePath, {
                originalTokens: part.tokenCount,
                compressedTokens: this.tokenCounter.countText(compressed.content),
                strategy: compressed.strategy,
                compressedAt: new Date()
              });
            }

            return this.applyPartContent(part, compressed.content);
          }
        });
      }

      if (part.contentType === "memory" && part.compressible) {
        candidates.push({
          priority: part.priority,
          order: order++,
          apply: async () => {
            const compressed = compressMemoryBlock(
              part.content,
              this.appConfig.packer.strategies.memory
            );
            return compressed ? this.applyPartContent(part, compressed) : false;
          }
        });
      }

      if (part.contentType === "system" && part.compressible) {
        candidates.push({
          priority: part.priority,
          order: order++,
          apply: async () => {
            const compressed = compressSystemBlock(
              part.content,
              this.appConfig.packer.strategies.system
            );
            return compressed ? this.applyPartContent(part, compressed) : false;
          }
        });
      }
    }

    return candidates.sort((left, right) => left.priority - right.priority || left.order - right.order);
  }

  async pack(
    requestBody: ChatCompletionRequest,
    session: SessionState,
    runtimeHeaders: RuntimeHeaders,
    options: PackingOptions
  ): Promise<PackedResult> {
    const originalMessages = Array.isArray(requestBody.messages) ? cloneMessages(requestBody.messages) : [];
    const tokensIn = this.tokenCounter.countMessages(originalMessages);
    const effectiveBudget = this.effectiveBudget(originalMessages.length, options.budgetOverride);
    const forceCompression = options.forceCompression || shouldForceCompressionFromConversation(originalMessages);

    session.currentTurn += 1;

    if (options.bypass || originalMessages.length === 0) {
      session.lastRequestMessages = cloneMessages(originalMessages);
      session.lastPackedMessages = cloneMessages(originalMessages);
      session.lastTokensIn = tokensIn;
      session.lastTokensOut = tokensIn;
      session.lastWarning = null;
      this.recordTokenHistory(session, tokensIn, effectiveBudget, false);

      return {
        messages: originalMessages,
        tokensIn,
        tokensOut: tokensIn,
        compressed: false,
        warning: null,
        recapCount: session.recaps.length,
        effectiveBudget
      };
    }

    const shouldAutoCompress =
      this.appConfig.packer.mode !== "manual" && tokensIn > effectiveBudget;

    if (!forceCompression && !shouldAutoCompress) {
      session.lastRequestMessages = cloneMessages(originalMessages);
      session.lastPackedMessages = cloneMessages(originalMessages);
      session.lastTokensIn = tokensIn;
      session.lastTokensOut = tokensIn;
      session.lastWarning = null;
      this.recordTokenHistory(session, tokensIn, effectiveBudget, false);

      return {
        messages: originalMessages,
        tokensIn,
        tokensOut: tokensIn,
        compressed: false,
        warning: null,
        recapCount: session.recaps.length,
        effectiveBudget
      };
    }

    const classification = classifyMessages(
      originalMessages,
      session,
      this.appConfig.packer,
      this.tokenCounter
    );
    const candidates = this.buildCandidates(
      classification.parts,
      requestBody,
      session,
      runtimeHeaders,
      forceCompression,
      classification.recentReferenceText,
      classification.referencedSymbols
    );

    let messages = cloneMessages(originalMessages);
    let tokensOut = tokensIn;
    let compressed = false;

    for (const candidate of candidates) {
      if (tokensOut <= effectiveBudget && (!forceCompression || compressed)) {
        break;
      }

      const changed = await candidate.apply();
      if (!changed) {
        continue;
      }

      compressed = true;
      messages = this.assembleMessages(classification.parts, originalMessages);
      tokensOut = this.tokenCounter.countMessages(messages);
    }

    const warning = tokensOut > effectiveBudget ? "budget_exceeded" : null;

    session.lastRequestMessages = cloneMessages(originalMessages);
    session.lastPackedMessages = cloneMessages(messages);
    session.lastTokensIn = tokensIn;
    session.lastTokensOut = tokensOut;
    session.lastWarning = warning;
    this.recordTokenHistory(session, tokensOut, effectiveBudget, compressed);

    return {
      messages,
      tokensIn,
      tokensOut,
      compressed,
      warning,
      recapCount: session.recaps.length,
      effectiveBudget
    };
  }
}
