import { createHash, randomUUID } from "node:crypto";
import type { ChatMessage, Pin, PinType } from "../types";

const FILE_PATH_PATTERN =
  /(?:^|[\s("'`])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+)(?=$|[\s)"'`:,\]])/g;
const URL_PATTERN = /:\/\//;
const COMPRESSED_MARKER = /^\[📦 Context Packer/m;

export function toTextContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }

  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === "string") {
          return item;
        }
        if (typeof item === "object" && item !== null) {
          const record = item as Record<string, unknown>;
          if (typeof record.text === "string") {
            return record.text;
          }
          if (typeof record.content === "string") {
            return record.content;
          }
        }
        return JSON.stringify(item);
      })
      .join("\n");
  }

  if (content === null || content === undefined) {
    return "";
  }

  return JSON.stringify(content);
}

export function isTextualContent(content: unknown): boolean {
  if (typeof content === "string") {
    return true;
  }
  if (!Array.isArray(content)) {
    return false;
  }

  return content.every((item) => {
    if (typeof item === "string") {
      return true;
    }
    if (typeof item !== "object" || item === null) {
      return false;
    }
    const record = item as Record<string, unknown>;
    return typeof record.text === "string" || typeof record.content === "string";
  });
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function opaqueRef(value: string): string {
  return sha256(value).slice(0, 12);
}

export function messageHash(message: ChatMessage): string {
  return sha256(JSON.stringify(message));
}

export function contentHash(text: string): string {
  return sha256(text.trim());
}

export function generateId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}

export function parseBooleanHeader(value: string | undefined): boolean {
  if (!value) {
    return false;
  }

  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

export function parsePositiveInteger(value: string | undefined): number | null {
  if (!value) {
    return null;
  }

  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return null;
  }

  return parsed;
}

export function detectMemoryBlock(text: string): boolean {
  return text.includes("## Active Memories");
}

export function splitMemoryBlock(text: string): [string | null, string] {
  const marker = "## Active Memories";
  const index = text.indexOf(marker);
  if (index === -1) {
    return [null, text];
  }

  const before = text.slice(0, index).trim();
  const after = text.slice(index).trim();
  return [before || null, after];
}

export function detectErrorLog(text: string): boolean {
  return (
    /(?:^|\n)\s*at\s+[^\n]+/m.test(text) ||
    /(?:Exception|Error:|Traceback \(most recent call last\))/m.test(text)
  );
}

export function detectToolOutput(role: string, text: string): boolean {
  if (role === "tool") {
    return true;
  }

  return (
    /\bstdout\b|\bstderr\b|\bexit code\b|\bnpm\b|\byarn\b|\bpnpm\b|\bcurl\b|\bsearch results\b/i.test(text) ||
    /^\$ /m.test(text)
  );
}

export function detectAlreadyCompressed(text: string): boolean {
  return COMPRESSED_MARKER.test(text);
}

export function detectFilePath(text: string): string | null {
  const explicit = text.match(/(?:File|FILE|file)\s*:\s*([^\s]+(?:\.[A-Za-z0-9_.-]+)?)/);
  if (explicit?.[1] && !URL_PATTERN.test(explicit[1])) {
    return explicit[1];
  }

  const fancy = text.match(/={2,}\s*File:\s*([^\s]+)\s*.*={2,}/i);
  if (fancy?.[1] && !URL_PATTERN.test(fancy[1])) {
    return fancy[1];
  }

  for (const match of text.matchAll(FILE_PATH_PATTERN)) {
    const value = match[1];
    if (!URL_PATTERN.test(value)) {
      return value;
    }
  }

  return null;
}

export function collectFilePaths(text: string): string[] {
  const values = new Set<string>();
  const explicit = detectFilePath(text);
  if (explicit) {
    values.add(explicit);
  }

  for (const match of text.matchAll(FILE_PATH_PATTERN)) {
    const value = match[1];
    if (!URL_PATTERN.test(value)) {
      values.add(value);
    }
  }

  return [...values];
}

export function looksLikeFileContent(text: string): boolean {
  const lines = text.split(/\r?\n/);
  if (lines.length < 8) {
    return false;
  }

  const codeSignals = lines.filter((line) =>
    /^\s*(export |import |class |interface |type |function |const |let |var |def |CREATE TABLE|# )/.test(line)
  ).length;

  return codeSignals >= 3;
}

export function extractReferencedSymbols(text: string): string[] {
  const values = new Set<string>();

  for (const match of text.matchAll(/`([A-Za-z_][A-Za-z0-9_]*)`/g)) {
    values.add(match[1]);
  }

  for (const match of text.matchAll(/\b(?:function|class|method|type|interface)\s+([A-Za-z_][A-Za-z0-9_]*)/g)) {
    values.add(match[1]);
  }

  return [...values];
}

export function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const regex = `^${escaped.replace(/\*/g, ".*")}$`;
  return new RegExp(regex);
}

export function matchesPin(pin: Pin, messageIndex: number, filePath: string | null, contentHashValue: string): boolean {
  if (pin.type === "message_index") {
    return Number(pin.pattern) === messageIndex;
  }

  if (pin.type === "content_hash") {
    return pin.pattern === contentHashValue;
  }

  if (!filePath) {
    return false;
  }

  if (pin.type === "file") {
    return pin.pattern === filePath;
  }

  if (pin.type === "file_glob") {
    return globToRegExp(pin.pattern).test(filePath);
  }

  return false;
}

export function parsePinHeader(rawValue: string): { type: PinType; pattern: string }[] {
  const parsed: { type: PinType; pattern: string }[] = [];

  for (const rawEntry of rawValue.split(",")) {
    const entry = rawEntry.trim();
    if (!entry) {
      continue;
    }

    const [type, ...rest] = entry.split(":");
    const pattern = rest.join(":").trim();
    if (!type || !pattern) {
      continue;
    }

    const normalized = type.trim();
    if (normalized === "message_index") {
      parsed.push({ type: "message_index", pattern });
      continue;
    }

    if (normalized === "file") {
      parsed.push({
        type: pattern.includes("*") ? "file_glob" : "file",
        pattern
      });
      continue;
    }

    if (normalized === "last") {
      parsed.push({ type: "last_n_turns", pattern });
      continue;
    }

    if (normalized === "content_hash") {
      parsed.push({ type: "content_hash", pattern });
    }
  }

  return parsed;
}

export function latestUserText(messages: ChatMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "user") {
      const text = toTextContent(messages[index].content).trim();
      return text || null;
    }
  }

  return null;
}

export function shouldForceCompressionFromConversation(messages: ChatMessage[]): boolean {
  const latest = latestUserText(messages);
  if (!latest) {
    return false;
  }

  return /\b(?:compress context|pack it down|pack the context|compress now)\b/i.test(latest);
}
