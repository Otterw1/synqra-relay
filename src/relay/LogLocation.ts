import { LOG_HEADER, parseLog } from "./RelayLogCodec";

/** The file name of a vault path, without touching the filesystem. */
export function logFileName(path: string): string {
  const normalized = path.replaceAll("\\", "/").replace(/\/+$/, "");
  const slash = normalized.lastIndexOf("/");
  return slash >= 0 ? normalized.slice(slash + 1) : normalized;
}

/**
 * A transport log starts with the header written by `ensureLogFile`; a note
 * that merely quotes the header further down is not one. A UTF-8 BOM is
 * tolerated because an external editor can add it.
 */
export function hasLogHeader(text: string | null): boolean {
  if (text === null) return false;
  const firstLine = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/, 1)[0]
    ?.trim();
  return firstLine === LOG_HEADER;
}

export interface LogCandidate {
  path: string;
  /** Full file text, or null when the file could not be read. */
  text: string | null;
}

/** Whether the file contains at least one readable Yjs record. */
export function hasLogRecords(text: string | null): boolean {
  if (text === null) return false;
  const parsed = parseLog(text);
  // Encrypted lines without the key still prove the log holds records.
  return parsed.records.length > 0 || (parsed.locked ?? 0) > 0;
}

/**
 * Paths that could be the configured log after a move. The candidate must
 * have the configured file's name, start with the transport header, and not
 * be the configured path itself. The same-name rule lives here so every caller
 * gets the same invariant.
 */
export function movedLogCandidates(
  configuredPath: string,
  candidates: readonly LogCandidate[],
): string[] {
  const name = logFileName(configuredPath).toLowerCase();
  if (name.length === 0) return [];

  const matches: string[] = [];
  for (const candidate of candidates) {
    if (candidate.path === configuredPath) continue;
    if (logFileName(candidate.path).toLowerCase() !== name) continue;
    if (!hasLogHeader(candidate.text)) continue;
    matches.push(candidate.path);
  }
  return matches;
}
