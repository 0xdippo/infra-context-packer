import {
  collectFilePaths,
  contentHash,
  detectAlreadyCompressed,
  detectErrorLog,
  detectFilePath,
  detectMemoryBlock,
  detectToolOutput,
  extractReferencedSymbols,
  generateId,
  isTextualContent,
  looksLikeFileContent,
  matchesPin,
  messageHash,
  parsePositiveInteger,
  splitMemoryBlock,
  toTextContent
} from "../lib/utils";
import type {
  ContextPackerConfig,
  MessagePart,
  SessionState
} from "../types";
import { TokenCounter } from "./tokenCounter";

type ClassificationResult = {
  parts: MessagePart[];
  recentReferenceText: string;
  referencedSymbols: Set<string>;
};

function buildRecentIndexSet(indices: number[], size: number): Set<number> {
  return new Set(indices.slice(-size));
}

function buildLastTurnAnchorIndices(messagesLength: number, session: SessionState): Set<number> {
  const values = session.pins
    .filter((pin) => pin.type === "last_n_turns")
    .map((pin) => parsePositiveInteger(pin.pattern))
    .filter((value): value is number => value !== null);

  if (values.length === 0) {
    return new Set<number>();
  }

  const keepCount = Math.max(...values);
  const anchored = new Set<number>();
  for (let index = Math.max(0, messagesLength - keepCount); index < messagesLength; index += 1) {
    anchored.add(index);
  }
  return anchored;
}

function updateReferencedFiles(session: SessionState, messages: { content: unknown }[]): void {
  for (const message of messages) {
    const text = toTextContent(message.content);
    for (const filePath of collectFilePaths(text)) {
      const existing = session.referencedFiles.get(filePath);
      if (existing) {
        existing.lastReferencedTurn = session.currentTurn;
        existing.referenceCount += 1;
      } else {
        session.referencedFiles.set(filePath, {
          lastReferencedTurn: session.currentTurn,
          referenceCount: 1
        });
      }
    }
  }
}

function computeActiveFiles(session: SessionState, config: ContextPackerConfig, recentReferenceText: string): Set<string> {
  const activeFiles = new Set<string>();
  for (const [filePath, reference] of session.referencedFiles.entries()) {
    if (session.currentTurn - reference.lastReferencedTurn < config.classification.active_file_lookback_turns) {
      activeFiles.add(filePath);
    }
  }

  for (const filePath of collectFilePaths(recentReferenceText)) {
    activeFiles.add(filePath);
  }

  return activeFiles;
}

function createPart(input: {
  messageIndex: number;
  partIndex: number;
  role: string;
  content: string;
  originalContent: unknown;
  originalMessage: MessagePart["originalMessage"];
  contentType: MessagePart["contentType"];
  priority: number;
  tokenCount: number;
  compressible: boolean;
  split: boolean;
  preserveOriginal: boolean;
  filePath: string | null;
  pinned: boolean;
  alreadyCompressed: boolean;
  isNonText: boolean;
  errorHash: string | null;
}): MessagePart {
  return {
    id: generateId("part"),
    messageIndex: input.messageIndex,
    partIndex: input.partIndex,
    role: input.role,
    content: input.content,
    originalContent: input.originalContent,
    originalMessage: input.originalMessage,
    contentType: input.contentType,
    priority: input.priority,
    tokenCount: input.tokenCount,
    compressible: input.compressible,
    removed: false,
    split: input.split,
    preserveOriginal: input.preserveOriginal,
    metadata: {
      filePath: input.filePath,
      pinned: input.pinned,
      alreadyCompressed: input.alreadyCompressed,
      isNonText: input.isNonText,
      errorHash: input.errorHash,
      sourceHash: null,
      messageHash: messageHash(input.originalMessage)
    }
  };
}

function topFrames(text: string, count: number): string[] {
  return text
    .split(/\r?\n/)
    .filter((line) => /^\s*at\s+/.test(line))
    .slice(0, count);
}

function errorHash(text: string, frameCount: number): string {
  const lines = text.split(/\r?\n/);
  const message = lines.find((line) => /(Exception|Error:|Traceback)/.test(line)) ?? lines[0] ?? "error";
  return contentHash([message.trim(), ...topFrames(text, frameCount)].join("\n"));
}

export function classifyMessages(
  messages: MessagePart["originalMessage"][],
  session: SessionState,
  config: ContextPackerConfig,
  tokenCounter: TokenCounter
): ClassificationResult {
  updateReferencedFiles(session, messages);

  const recentConversationCandidates = messages
    .map((message, index) => ({ role: message.role, index }))
    .filter((item) => item.role === "user" || item.role === "assistant")
    .map((item) => item.index);
  const recentToolCandidates = messages
    .map((message, index) => ({ message, index }))
    .filter((item) => detectToolOutput(item.message.role, toTextContent(item.message.content)))
    .map((item) => item.index);

  const recentConversationSet = buildRecentIndexSet(
    recentConversationCandidates,
    config.classification.recent_conversation_turns
  );
  const recentToolSet = buildRecentIndexSet(
    recentToolCandidates,
    config.classification.recent_tool_turns
  );
  const lastTurnAnchorIndices = buildLastTurnAnchorIndices(messages.length, session);
  const recentReferenceText = messages
    .slice(-config.classification.active_file_lookback_turns)
    .map((message) => toTextContent(message.content))
    .filter((text) => !looksLikeFileContent(text) && detectFilePath(text) === null)
    .join("\n");
  const activeFiles = computeActiveFiles(session, config, recentReferenceText);
  const referencedSymbols = new Set(extractReferencedSymbols(recentReferenceText));
  const parts: MessagePart[] = [];

  messages.forEach((message, messageIndex) => {
    const role = message.role;
    const originalText = toTextContent(message.content);
    const isNonText = !isTextualContent(message.content);
    const splitSystem = role === "system" && detectMemoryBlock(originalText);
    const segments = splitSystem
      ? splitMemoryBlock(originalText)
          .map((segment, partIndex) => ({ content: segment, partIndex }))
          .filter((segment): segment is { content: string; partIndex: number } => typeof segment.content === "string")
      : [{ content: originalText, partIndex: 0 }];

    for (const segment of segments) {
      const text = segment.content;
      const filePath = detectFilePath(text);
      const messageContentHash = contentHash(text);
      const pinned =
        lastTurnAnchorIndices.has(messageIndex) ||
        session.pins.some((pin) => matchesPin(pin, messageIndex, filePath, messageContentHash));
      const alreadyCompressed = detectAlreadyCompressed(text);
      let contentType: MessagePart["contentType"];

      if (pinned) {
        contentType = "anchor";
      } else if (role === "system" && splitSystem && segment.partIndex === 1) {
        contentType = "memory";
      } else if (role === "system") {
        contentType = "system";
      } else if (detectErrorLog(text)) {
        contentType = "error_log";
      } else if (detectToolOutput(role, text)) {
        contentType = recentToolSet.has(messageIndex) ? "tool_output_recent" : "tool_output_old";
      } else if (filePath || looksLikeFileContent(text)) {
        const isActive =
          (filePath !== null && activeFiles.has(filePath)) ||
          messageIndex >= messages.length - config.classification.active_file_lookback_turns;
        contentType = isActive ? "file_active" : "file_stale";
      } else {
        contentType = recentConversationSet.has(messageIndex)
          ? "conversation_recent"
          : "conversation_old";
      }

      const compressible =
        !pinned &&
        !alreadyCompressed &&
        !isNonText &&
        contentType !== "conversation_recent" &&
        contentType !== "tool_output_recent" &&
        text.trim().length > 0;

      parts.push(
        createPart({
          messageIndex,
          partIndex: segment.partIndex,
          role,
          content: text,
          originalContent: message.content,
          originalMessage: message,
          contentType,
          priority: config.priorities[contentType],
          tokenCount: tokenCounter.countText(text),
          compressible,
          split: splitSystem,
          preserveOriginal: !splitSystem,
          filePath,
          pinned,
          alreadyCompressed,
          isNonText,
          errorHash: contentType === "error_log" ? errorHash(text, config.strategies.error_log.top_frames) : null
        })
      );
    }
  });

  return {
    parts,
    recentReferenceText,
    referencedSymbols
  };
}
