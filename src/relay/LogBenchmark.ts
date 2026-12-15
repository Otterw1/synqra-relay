import { parseLog } from "./RelayLogCodec";

/**
 * Soft size limits for the transport log, used to warn before a long
 * append-only history makes loading and parsing noticeably slow.
 *
 * This module only reports size and timing. It never rewrites the log; the
 * user decides when to clear it.
 *
 * Usage:
 *   const status = logSizeStatus(lines, bytes);
 *   if (status.message) new Notice(status.message);
 *   const timing = benchmarkLog(text); // { parseMs, records, skipped }
 */

export const LARGE_LOG_LINES = 2000;
export const VERY_LARGE_LOG_LINES = 10000;
export const LARGE_LOG_BYTES = 1_000_000;
export const VERY_LARGE_LOG_BYTES = 5_000_000;

export type LogSizeLevel = "ok" | "large" | "very-large";

export interface LogSizeStatus {
  level: LogSizeLevel;
  lines: number;
  bytes: number;
  message: string | null;
}

export function logSizeStatus(lines: number, bytes: number): LogSizeStatus {
  const safeLines = Math.max(0, lines);
  const safeBytes = Math.max(0, bytes);
  let level: LogSizeLevel = "ok";
  if (
    safeLines >= VERY_LARGE_LOG_LINES ||
    safeBytes >= VERY_LARGE_LOG_BYTES
  ) {
    level = "very-large";
  } else if (safeLines >= LARGE_LOG_LINES || safeBytes >= LARGE_LOG_BYTES) {
    level = "large";
  }

  if (level === "ok") {
    return { level, lines: safeLines, bytes: safeBytes, message: null };
  }

  if (level === "large") {
    const kb = Math.max(1, Math.round(safeBytes / 1000));
    return {
      level,
      lines: safeLines,
      bytes: safeBytes,
      message: `Synqra Relay: the transport log is large (~${safeLines} lines, ${kb} KB). Clearing the log keeps it small; see Settings > Synqra Relay.`,
    };
  }

  const mb = (safeBytes / 1_000_000).toFixed(1);
  return {
    level,
    lines: safeLines,
    bytes: safeBytes,
    message: `Synqra Relay: the transport log is very large (~${safeLines} lines, ${mb} MB). Save time to clear it when other devices are idle; see Settings > Synqra Relay.`,
  };
}

export interface LogBenchmark {
  parseMs: number;
  records: number;
  skipped: number;
}

/** Time one full parse of `text` with the real log parser. */
export function benchmarkLog(text: string): LogBenchmark {
  const started = performance.now();
  const parsed = parseLog(text);
  const parseMs = performance.now() - started;
  return {
    parseMs,
    records: parsed.records.length,
    skipped: parsed.skipped,
  };
}
