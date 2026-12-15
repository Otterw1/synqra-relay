import * as Y from "yjs";
import { LOG_HEADER, encodeLine, parseLog } from "./RelayLogCodec";

/**
 * Local copies of the transport log, taken before it is replaced.
 *
 * A backup is only useful if it can be read back, so `create` verifies the
 * stored text byte for byte and fails the operation when it cannot. Restore is
 * merge-aware: it appends the records the current log lacks instead of writing
 * an old snapshot over newer history from another device.
 */
export interface BackupStorage {
  /** File names directly inside the backup folder, without a directory. */
  list(): Promise<string[]>;
  read(name: string): Promise<string | null>;
  write(name: string, text: string): Promise<void>;
  remove(name: string): Promise<void>;
}

export type BackupReason = "compact" | "restore";

export interface BackupEntry {
  name: string;
  reason: BackupReason;
  /** Exact source log path hash, so another log's copy can be recognised. */
  logHash: string;
  /** The source log path, flattened for the file name. */
  logLabel: string;
  /** UTC timestamp from the file name, `YYYY-MM-DD HH:MM:SS`. */
  createdAt: string;
  bytes: number;
  records: number;
  skipped: number;
}

/** Old backups are removed after this many newer ones exist per log. */
export const BACKUP_LIMIT = 5;

const NAME_RE =
  /^(\d{8})-(\d{6})-(\d{3})__(compact|restore)__([0-9a-f]{8})__([A-Za-z0-9._-]{1,80})\.md$/;

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

/** Sortable UTC stamp; no characters that are invalid in Windows file names. */
export function backupStamp(date: Date): string {
  return [
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`,
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`,
    pad(date.getUTCMilliseconds(), 3),
  ].join("-");
}

/** Small stable hash of the exact path; not security-sensitive. */
export function backupLogHash(logPath: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < logPath.length; index += 1) {
    hash ^= logPath.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** Human label for a backup reason, shared by diagnostics and the chooser. */
export function backupReasonLabel(reason: BackupReason): string {
  return reason === "compact" ? "before a clear" : "before a restore";
}

/** Flatten a vault path so it cannot add directories to the backup name. */
export function backupLogSlug(logPath: string): string {
  const slug = logPath
    .trim()
    .replace(/\.md$/i, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return slug.length > 0 ? slug : "log";
}

export function backupFileName(
  logPath: string,
  reason: BackupReason,
  date = new Date(),
): string {
  return `${backupStamp(date)}__${reason}__${backupLogHash(logPath)}__${backupLogSlug(logPath)}.md`;
}

/**
 * Parse one of our file names. Anything else is refused, so a name from the
 * settings UI can never point outside the backup folder.
 */
export function parseBackupName(
  name: string,
): Omit<BackupEntry, "bytes" | "records" | "skipped"> | null {
  const match = NAME_RE.exec(name);
  if (!match) return null;
  const [, day, time, , reason, logHash, slug] = match;
  if (!day || !time || !logHash || !slug) return null;
  if (reason !== "compact" && reason !== "restore") return null;
  return {
    name,
    reason,
    logHash,
    logLabel: slug,
    createdAt: `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(
      6,
      8,
    )} ${time.slice(0, 2)}:${time.slice(2, 4)}:${time.slice(4, 6)}`,
  };
}

export interface MergedLog {
  text: string;
  /** Valid backup records appended to the current text. */
  added: number;
  /** Valid backup records, whether appended or already present. */
  usable: number;
  /** Backup lines that are malformed or carry unusable Yjs bytes. */
  skipped: number;
}

/** A grammatically valid line can still carry truncated or corrupt bytes. */
export function isUsableLogUpdate(update: Uint8Array): boolean {
  const doc = new Y.Doc({ gc: true });
  try {
    Y.applyUpdate(doc, update);
    return true;
  } catch {
    return false;
  } finally {
    doc.destroy();
  }
}

/**
 * Append the backup's missing records to the current log.
 *
 * The current text is kept verbatim as a prefix, so Relay sees an insertion
 * rather than a replacement. Yjs updates are idempotent and commutative, so
 * the union of both logs is the merged state; records are deduplicated by
 * document and payload and checked before anything is written.
 */
export function mergeLogText(
  current: string,
  backup: string,
  key?: Uint8Array | null,
): MergedLog {
  const existing = new Set(
    parseLog(current, key).records.map(
      (record) => `${record.docId}\u0000${record.key}`,
    ),
  );
  const parsed = parseLog(backup, key);
  const lines: string[] = [];
  let skipped = parsed.skipped;
  let usable = 0;

  for (const record of parsed.records) {
    const identity = `${record.docId}\u0000${record.key}`;
    if (existing.has(identity)) {
      usable += 1;
      continue;
    }
    if (!isUsableLogUpdate(record.update)) {
      skipped += 1;
      continue;
    }
    usable += 1;
    existing.add(identity);
    lines.push(encodeLine(record.docId, record.update, key));
  }

  if (lines.length === 0) {
    return { text: current, added: 0, usable, skipped };
  }

  const base =
    current.length === 0
      ? `${LOG_HEADER}\n`
      : current.endsWith("\n")
        ? current
        : `${current}\n`;
  return {
    text: `${base}${lines.join("\n")}\n`,
    added: lines.length,
    usable,
    skipped,
  };
}

export class CompactionBackups {
  constructor(
    private readonly storage: BackupStorage,
    private readonly limit = BACKUP_LIMIT,
    /** Current log key, so encrypted backups report their record count. */
    private readonly keyProvider: () => Uint8Array | null = () => null,
  ) {}

  /**
   * Store `text` and prove it reads back unchanged. Throws (and removes the
   * failed copy) instead of letting a compaction proceed unbacked.
   */
  async create(
    text: string,
    logPath: string,
    reason: BackupReason,
    now = new Date(),
    /** A copy retention must not drop; a restore keeps its own source. */
    alsoKeep?: string,
  ): Promise<BackupEntry> {
    const name = backupFileName(logPath, reason, now);
    const meta = parseBackupName(name);
    if (!meta) throw new Error(`invalid backup name "${name}"`);

    try {
      await this.storage.write(name, text);
    } catch (error) {
      // A failed write can still leave a partial file; never offer it.
      try {
        await this.storage.remove(name);
      } catch {
        // The write error below is the useful one.
      }
      throw error;
    }

    let readBack: string | null = null;
    try {
      readBack = await this.storage.read(name);
    } catch {
      readBack = null;
    }
    if (readBack !== text) {
      try {
        await this.storage.remove(name);
      } catch {
        // The verification error below is the useful one.
      }
      throw new Error(`backup "${name}" did not read back verbatim`);
    }

    const parsed = parseLog(text, this.keyProvider());
    await this.prune(name, alsoKeep);
    return {
      ...meta,
      bytes: text.length,
      records: parsed.records.length,
      skipped: parsed.skipped,
    };
  }

  /**
   * Newest first; unreadable backups are omitted rather than offered, but
   * named so the caller can say they exist instead of "no backups yet".
   */
  async listWithSkipped(): Promise<{
    entries: BackupEntry[];
    unreadable: string[];
  }> {
    const entries: BackupEntry[] = [];
    const unreadable: string[] = [];
    for (const name of await this.validNames()) {
      const meta = parseBackupName(name);
      if (!meta) continue;
      let text: string | null = null;
      try {
        text = await this.storage.read(name);
      } catch {
        text = null;
      }
      if (text === null) {
        unreadable.push(name);
        continue;
      }
      const parsed = parseLog(text, this.keyProvider());
      entries.push({
        ...meta,
        bytes: text.length,
        records: parsed.records.length,
        skipped: parsed.skipped,
      });
    }
    return { entries, unreadable };
  }

  async read(name: string): Promise<string | null> {
    if (!parseBackupName(name)) {
      throw new Error(`"${name}" is not a Synqra Relay backup`);
    }
    return await this.storage.read(name);
  }

  private async validNames(): Promise<string[]> {
    const names = (await this.storage.list()).filter(
      (name) => parseBackupName(name) !== null,
    );
    names.sort((left, right) => (left < right ? 1 : left > right ? -1 : 0));
    return names;
  }

  /**
   * Keep `limit` copies per source log, so clearing one log never prunes the
   * recovery history of another. Best effort: a failed prune must not fail
   * the backup that was just made.
   */
  private async prune(keep: string, alsoKeep?: string): Promise<void> {
    const counts = new Map<string, number>();
    for (const name of await this.validNames()) {
      const meta = parseBackupName(name);
      if (!meta) continue;
      const count = counts.get(meta.logHash) ?? 0;
      if (count < this.limit || name === keep || name === alsoKeep) {
        counts.set(meta.logHash, count + 1);
        continue;
      }
      try {
        await this.storage.remove(name);
      } catch {
        // Try again after the next backup.
      }
    }
  }
}
