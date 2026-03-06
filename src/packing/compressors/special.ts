import type { MemoryStrategyConfig, SystemStrategyConfig } from "../../types";

export function compressMemoryBlock(text: string, strategy: MemoryStrategyConfig): string | null {
  const lines = text.split(/\r?\n/);
  const header = lines.slice(0, strategy.preserve_header_lines);
  const body = lines.slice(strategy.preserve_header_lines).filter((line) => line.trim());
  if (body.length <= 3) {
    return null;
  }

  const keepCount = Math.max(3, Math.ceil(body.length / 2));
  const kept = strategy.trim_from_end ? body.slice(0, keepCount) : body.slice(-keepCount);
  const omitted = body.length - kept.length;

  return [
    "[📦 Context Packer — Memory block trimmed]",
    ...header,
    ...kept,
    omitted > 0 ? `... ${omitted} memory lines omitted` : ""
  ]
    .filter(Boolean)
    .join("\n");
}

export function compressSystemBlock(text: string, strategy: SystemStrategyConfig): string | null {
  const paragraphs = text
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean);

  if (paragraphs.length <= strategy.keep_paragraphs) {
    return null;
  }

  const kept = paragraphs.slice(0, strategy.keep_paragraphs);
  const omitted = paragraphs.length - kept.length;
  return [
    "[📦 Context Packer — System prompt trimmed]",
    kept.join("\n\n"),
    `... ${omitted} paragraphs omitted`
  ].join("\n\n");
}
