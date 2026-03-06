import { extractReferencedSymbols } from "../../lib/utils";
import type { FileStrategyConfig, MessagePart } from "../../types";

type FileCompressionResult = {
  content: string;
  strategy: string;
};

type TsDeclaration = {
  name: string | null;
  signature: string;
  fullText: string;
};

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function detectLanguage(filePath: string | null, body: string): "ts" | "js" | "py" | "json" | "yaml" | "md" | "sql" | "generic" {
  const lower = (filePath ?? "").toLowerCase();
  if (/\.(tsx?|mjs|cjs)$/.test(lower)) {
    return /\.(ts|tsx)$/.test(lower) ? "ts" : "js";
  }
  if (lower.endsWith(".py")) {
    return "py";
  }
  if (lower.endsWith(".json")) {
    return "json";
  }
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) {
    return "yaml";
  }
  if (lower.endsWith(".md")) {
    return "md";
  }
  if (lower.endsWith(".sql")) {
    return "sql";
  }
  if (body.trim().startsWith("{") || body.trim().startsWith("[")) {
    return "json";
  }
  return "generic";
}

function extractFileBody(text: string): { filePath: string | null; body: string } {
  const lines = text.split(/\r?\n/);
  const first = lines[0] ?? "";
  const fileLine =
    first.match(/(?:File|file)\s*:\s*([^\s]+(?:\.[A-Za-z0-9_.-]+)?)/)?.[1] ??
    first.match(/={2,}\s*File:\s*([^\s]+)\s*.*={2,}/i)?.[1] ??
    null;

  if (fileLine && lines.length > 1) {
    return {
      filePath: fileLine,
      body: lines.slice(1).join("\n").trim()
    };
  }

  return {
    filePath: fileLine,
    body: text.trim()
  };
}

function readSignatureLines(lines: string[], start: number, maxLines = 6): string {
  const chunk: string[] = [];
  for (let index = start; index < lines.length && index < start + maxLines; index += 1) {
    chunk.push(lines[index]);
    if (/[{;:]$/.test(lines[index].trim()) || lines[index].includes("=>")) {
      break;
    }
  }
  return collapseWhitespace(chunk.join(" "));
}

function countBraceDelta(value: string): number {
  const opens = (value.match(/{/g) ?? []).length;
  const closes = (value.match(/}/g) ?? []).length;
  return opens - closes;
}

function findJsBlockEnd(lines: string[], start: number): number {
  if (lines[start].trim().endsWith(";")) {
    return start;
  }

  let depth = 0;
  let seenOpen = false;
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.includes("{")) {
      seenOpen = true;
    }
    depth += countBraceDelta(line);
    if (seenOpen && depth <= 0) {
      return index;
    }
  }
  return Math.min(lines.length - 1, start + 20);
}

function collectJsDeclarations(
  body: string,
  strategy: FileStrategyConfig,
  referencedSymbols: Set<string>,
  active: boolean
): TsDeclaration[] {
  const lines = body.split(/\r?\n/);
  const declarations: TsDeclaration[] = [];
  let commentStart = -1;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (strategy.keep_comments && /^\s*\/\*\*/.test(line)) {
      commentStart = index;
    }
    if (commentStart >= 0 && /\*\//.test(line)) {
      continue;
    }

    const match =
      line.match(/^\s*export\s+(?:async\s+)?function\s+([A-Za-z_][A-Za-z0-9_]*)/) ??
      line.match(/^\s*(?:async\s+)?function\s+([A-Za-z_][A-Za-z0-9_]*)/) ??
      line.match(/^\s*export\s+class\s+([A-Za-z_][A-Za-z0-9_]*)/) ??
      line.match(/^\s*class\s+([A-Za-z_][A-Za-z0-9_]*)/) ??
      line.match(/^\s*export\s+(?:const|let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=/) ??
      line.match(/^\s*(?:const|let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=/) ??
      line.match(/^\s*export\s+(?:type|interface|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/) ??
      line.match(/^\s*(?:type|interface|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/);

    if (!match) {
      continue;
    }

    const name = match[1] ?? null;
    const start = strategy.keep_comments && commentStart >= 0 ? commentStart : index;
    const keepFull = active && name !== null && referencedSymbols.has(name);
    const end = keepFull ? findJsBlockEnd(lines, index) : index;
    const signature = readSignatureLines(lines, index);
    const fullText = lines.slice(start, end + 1).join("\n").trimEnd();

    declarations.push({
      name,
      signature,
      fullText
    });

    if (keepFull) {
      index = end;
    }
    commentStart = -1;
  }

  return declarations;
}

function compressTsLike(
  body: string,
  strategy: FileStrategyConfig,
  referencedSymbols: Set<string>,
  active: boolean
): { body: string; label: string } {
  const declarations = collectJsDeclarations(body, strategy, referencedSymbols, active);
  if (declarations.length === 0) {
    return {
      body: compressGeneric(body, strategy),
      label: "generic excerpt"
    };
  }

  const fullNames: string[] = [];
  const chunks = declarations.map((declaration) => {
    if (active && declaration.name && referencedSymbols.has(declaration.name)) {
      fullNames.push(declaration.name);
      return declaration.fullText;
    }

    const elided =
      declaration.signature.endsWith(";") || declaration.signature.includes("type ")
        ? declaration.signature
        : `${declaration.signature.replace(/\{$/, "").trim()} { ... }`;
    return elided;
  });

  return {
    body: chunks.join("\n\n"),
    label:
      active && fullNames.length > 0
        ? `showing full: ${fullNames.join(", ")}, signatures for rest`
        : "signatures only"
  };
}

function findPythonBlockEnd(lines: string[], start: number): number {
  const baseIndent = (lines[start].match(/^\s*/) ?? [""])[0].length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) {
      continue;
    }
    const indent = (line.match(/^\s*/) ?? [""])[0].length;
    if (indent <= baseIndent && !line.trimStart().startsWith("#")) {
      return index - 1;
    }
  }
  return lines.length - 1;
}

function compressPython(
  body: string,
  strategy: FileStrategyConfig,
  referencedSymbols: Set<string>,
  active: boolean
): { body: string; label: string } {
  const lines = body.split(/\r?\n/);
  const chunks: string[] = [];
  const fullNames: string[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const match =
      line.match(/^\s*def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/) ??
      line.match(/^\s*class\s+([A-Za-z_][A-Za-z0-9_]*)/);
    if (!match) {
      if (/#\s*(?:TODO|FIXME|NOTE)/.test(line)) {
        chunks.push(line.trimEnd());
      }
      continue;
    }

    const name = match[1];
    if (active && referencedSymbols.has(name)) {
      const end = findPythonBlockEnd(lines, index);
      chunks.push(lines.slice(index, end + 1).join("\n").trimEnd());
      fullNames.push(name);
      index = end;
    } else {
      chunks.push(`${collapseWhitespace(line)} ...`);
    }
  }

  if (chunks.length === 0) {
    return {
      body: compressGeneric(body, strategy),
      label: "generic excerpt"
    };
  }

  return {
    body: chunks.join("\n\n"),
    label:
      active && fullNames.length > 0
        ? `showing full: ${fullNames.join(", ")}, signatures for rest`
        : "signatures only"
  };
}

function truncateJsonValue(value: unknown, depth: number, maxDepth: number, maxItems: number): unknown {
  if (depth >= maxDepth) {
    if (Array.isArray(value)) {
      return `${value.length} items`;
    }
    if (value && typeof value === "object") {
      return "[Object]";
    }
    return value;
  }

  if (Array.isArray(value)) {
    const items = value.slice(0, maxItems).map((item) =>
      truncateJsonValue(item, depth + 1, maxDepth, maxItems)
    );
    if (value.length > maxItems) {
      items.push(`... ${value.length - maxItems} more items`);
    }
    return items;
  }

  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      result[key] = truncateJsonValue(child, depth + 1, maxDepth, maxItems);
    }
    return result;
  }

  return value;
}

function compressJson(body: string, strategy: FileStrategyConfig): { body: string; label: string } {
  const parsed = JSON.parse(body);
  const truncated = truncateJsonValue(parsed, 0, 2, strategy.max_array_items);
  return {
    body: JSON.stringify(truncated, null, 2),
    label: "top-level keys"
  };
}

function compressYaml(body: string): { body: string; label: string } {
  const lines = body.split(/\r?\n/);
  const kept: string[] = [];
  const arrayCountByIndent = new Map<number, number>();

  for (const line of lines) {
    if (!line.trim()) {
      continue;
    }
    const indent = (line.match(/^\s*/) ?? [""])[0].length;
    if (indent > 4) {
      continue;
    }

    if (line.trimStart().startsWith("-")) {
      const count = (arrayCountByIndent.get(indent) ?? 0) + 1;
      arrayCountByIndent.set(indent, count);
      if (count > 3) {
        continue;
      }
    }

    kept.push(line);
  }

  return {
    body: kept.join("\n"),
    label: "top-level keys"
  };
}

function compressMarkdown(body: string): { body: string; label: string } {
  const sections = body.split(/^##?\s+/m);
  const headings = body.match(/^##?\s+.+$/gm) ?? [];
  if (headings.length === 0) {
    return {
      body: compressGeneric(body, { generic_head_lines: 20, generic_tail_lines: 10 } as FileStrategyConfig),
      label: "generic excerpt"
    };
  }

  const chunks = headings.map((heading, index) => {
    const section = sections[index + 1] ?? "";
    const firstSentence = section.replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s+/)[0] ?? "";
    return `${heading}\n${firstSentence}`;
  });

  return {
    body: chunks.join("\n\n"),
    label: "headings and summaries"
  };
}

function compressSql(body: string): { body: string; label: string } {
  const matches = body.match(/CREATE\s+TABLE[\s\S]*?;/gi);
  if (!matches || matches.length === 0) {
    return {
      body: compressGeneric(body, { generic_head_lines: 20, generic_tail_lines: 10 } as FileStrategyConfig),
      label: "generic excerpt"
    };
  }

  return {
    body: matches.join("\n\n"),
    label: "schema only"
  };
}

function compressGeneric(body: string, strategy: Pick<FileStrategyConfig, "generic_head_lines" | "generic_tail_lines">): string {
  const lines = body.split(/\r?\n/);
  if (lines.length <= strategy.generic_head_lines + strategy.generic_tail_lines) {
    return body;
  }

  const omitted = lines.length - strategy.generic_head_lines - strategy.generic_tail_lines;
  return [
    ...lines.slice(0, strategy.generic_head_lines),
    `... (${omitted} lines omitted)`,
    ...lines.slice(-strategy.generic_tail_lines)
  ].join("\n");
}

export function compressFilePart(
  part: MessagePart,
  strategy: FileStrategyConfig,
  recentReferenceText: string,
  referencedSymbols: Set<string>
): FileCompressionResult | null {
  const { filePath: embeddedPath, body } = extractFileBody(part.content);
  const filePath = part.metadata.filePath ?? embeddedPath;
  const language = detectLanguage(filePath, body);
  const active = part.contentType === "file_active" && strategy.active_file_strategy === "smart_chunk";
  const symbols = new Set<string>([...referencedSymbols, ...extractReferencedSymbols(recentReferenceText)]);

  let compressedBody: string;
  let label: string;

  try {
    switch (language) {
      case "ts":
      case "js": {
        const result = compressTsLike(body, strategy, symbols, active);
        compressedBody = result.body;
        label = result.label;
        break;
      }
      case "py": {
        const result = compressPython(body, strategy, symbols, active);
        compressedBody = result.body;
        label = result.label;
        break;
      }
      case "json": {
        const result = compressJson(body, strategy);
        compressedBody = result.body;
        label = result.label;
        break;
      }
      case "yaml": {
        const result = compressYaml(body);
        compressedBody = result.body;
        label = result.label;
        break;
      }
      case "md": {
        const result = compressMarkdown(body);
        compressedBody = result.body;
        label = result.label;
        break;
      }
      case "sql": {
        const result = compressSql(body);
        compressedBody = result.body;
        label = result.label;
        break;
      }
      default:
        compressedBody = compressGeneric(body, strategy);
        label = "generic excerpt";
        break;
    }
  } catch {
    compressedBody = compressGeneric(body, strategy);
    label = "generic excerpt";
  }

  const originalLines = body.split(/\r?\n/).length;
  if (!compressedBody.trim() || compressedBody.trim() === body.trim()) {
    return null;
  }

  return {
    strategy: label,
    content: [
      `[📦 Context Packer — File compressed: ${filePath ?? "inline file"}, ${originalLines} lines -> ${label}]`,
      compressedBody
    ].join("\n\n")
  };
}
