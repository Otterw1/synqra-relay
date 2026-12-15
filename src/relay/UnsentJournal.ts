/**
 * Local journal of Yjs updates that may not have reached the transport log.
 *
 * Updates queued while the transport view is closed, or appended to a view
 * that Relay later overwrote, live only in memory. A reload or crash before
 * the view reopens would drop them from the shared log. This journal keeps a
 * small local copy in the plugin's configuration folder until the matching
 * record is seen in the log, so the transport can queue it again on the next
 * load.
 *
 * The file is plain JSON and local to the device, like the backups. It is
 * never synced and never put in a shared folder.
 */

export interface JournalEntry {
  /** Vault path of the drawing document the update belongs to. */
  docId: string;
  /** Base64 payload, the same value used as the log record's dedupe key. */
  key: string;
  /** The Yjs update itself, standard base64. */
  update: string;
}

export const JOURNAL_VERSION = 1;
/** Older entries are dropped past this count so the file stays bounded. */
export const JOURNAL_LIMIT = 5000;

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    const chunk = bytes.subarray(
      index,
      Math.min(index + chunkSize, bytes.length),
    );
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function encodeJournalUpdate(update: Uint8Array): string {
  return bytesToBase64(update);
}

export function decodeJournalUpdate(value: string): Uint8Array | null {
  if (value.length === 0 || value.length % 4 !== 0) return null;
  if (!BASE64_RE.test(value)) return null;
  try {
    const binary = atob(value);
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

function validEntry(raw: unknown): JournalEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.docId !== "string" || record.docId.length === 0) {
    return null;
  }
  if (typeof record.key !== "string" || record.key.length === 0) return null;
  if (typeof record.update !== "string" || record.update.length === 0) {
    return null;
  }
  const update = decodeJournalUpdate(record.update);
  if (!update || update.length === 0) return null;
  return { docId: record.docId, key: record.key, update: record.update };
}

/**
 * Read the journal. Anything that is not a version 1 journal yields an empty
 * list; a bad individual entry is skipped so one damaged line cannot block
 * the others.
 */
export function parseJournal(text: string): JournalEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return [];
  }
  const record = parsed as Record<string, unknown>;
  if (record.version !== JOURNAL_VERSION) return [];
  if (!Array.isArray(record.entries)) return [];

  const entries: JournalEntry[] = [];
  const seen = new Set<string>();
  for (const raw of record.entries) {
    const entry = validEntry(raw);
    if (!entry || seen.has(entry.key)) continue;
    seen.add(entry.key);
    entries.push(entry);
  }
  return entries;
}

export function serializeJournal(entries: readonly JournalEntry[]): string {
  return JSON.stringify(
    {
      version: JOURNAL_VERSION,
      entries: entries.map((entry) => ({
        docId: entry.docId,
        key: entry.key,
        update: entry.update,
      })),
    },
    null,
    2,
  );
}

/**
 * Return a new list with `incoming` appended after `existing`, deduplicated by
 * `key`. When the cap is exceeded, the oldest entries are dropped.
 */
export function addJournalEntries(
  existing: JournalEntry[],
  incoming: readonly JournalEntry[],
): JournalEntry[] {
  const merged: JournalEntry[] = [];
  const seen = new Set<string>();
  for (const entry of [...existing, ...incoming]) {
    if (seen.has(entry.key)) continue;
    seen.add(entry.key);
    merged.push(entry);
  }
  if (merged.length > JOURNAL_LIMIT) {
    return merged.slice(merged.length - JOURNAL_LIMIT);
  }
  return merged;
}

export function removeJournalKeys(
  entries: readonly JournalEntry[],
  keys: ReadonlySet<string>,
): JournalEntry[] {
  return entries.filter((entry) => !keys.has(entry.key));
}

export interface JournalStorage {
  read(): Promise<string | null>;
  write(text: string): Promise<void>;
  remove(): Promise<void>;
}

/** The adapter methods the journal needs; Obsidian's DataAdapter satisfies it. */
export interface JournalAdapter {
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<string>;
  write(path: string, data: string): Promise<void>;
  remove(path: string): Promise<void>;
  mkdir?(path: string): Promise<void>;
}

/** One journal file per log, stored outside every Relay-shared folder. */
export class FileJournalStorage implements JournalStorage {
  constructor(
    private readonly adapter: JournalAdapter,
    private readonly path: string,
  ) {}

  async read(): Promise<string | null> {
    try {
      if (!(await this.adapter.exists(this.path))) return null;
      return await this.adapter.read(this.path);
    } catch {
      return null;
    }
  }

  async write(text: string): Promise<void> {
    const slash = this.path.lastIndexOf("/");
    if (slash > 0 && this.adapter.mkdir) {
      const directory = this.path.slice(0, slash);
      try {
        if (!(await this.adapter.exists(directory))) {
          await this.adapter.mkdir(directory);
        }
      } catch {
        // A concurrent creation or a non-folder entry is settled by `write`:
        // if the folder really is missing, the write below throws.
      }
    }
    await this.adapter.write(this.path, text);
  }

  async remove(): Promise<void> {
    try {
      if (await this.adapter.exists(this.path)) await this.adapter.remove(this.path);
    } catch {
      // Best effort: a journal that cannot be removed is overwritten later.
    }
  }
}
