import type { ErrorLogStrategyConfig } from "../../types";

export function extractErrorMessage(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.find((line) => /(Exception|Error:|Traceback)/.test(line)) ?? lines[0] ?? "error";
}

export function formatCompressedError(
  message: string,
  count: number,
  turn: number,
  strategy: ErrorLogStrategyConfig
): string {
  return strategy.old_format
    .replace("{message}", message)
    .replace("{count}", String(count))
    .replace("{turn}", String(turn));
}
