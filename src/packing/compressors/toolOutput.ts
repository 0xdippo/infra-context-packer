import type { ToolOutputStrategyConfig } from "../../types";

function compactSearchResults(text: string): string | null {
  const lines = text.split(/\r?\n/);
  const results = lines.filter((line) => /https?:\/\//.test(line));
  if (results.length === 0) {
    return null;
  }
  return results.join("\n");
}

export function compressToolOutput(
  text: string,
  strategy: ToolOutputStrategyConfig
): string | null {
  const lines = text.split(/\r?\n/);
  if (lines.length <= strategy.old_max_lines) {
    return null;
  }

  const compacted = strategy.search_results_compact ? compactSearchResults(text) : null;
  const body =
    compacted ??
    [...lines.slice(0, strategy.old_max_lines), `... ${lines.length - strategy.old_max_lines} more lines truncated`].join(
      "\n"
    );

  return [
    `[📦 Context Packer — Tool output truncated: ${lines.length} lines -> ${Math.min(lines.length, strategy.old_max_lines)} lines]`,
    body
  ].join("\n\n");
}
