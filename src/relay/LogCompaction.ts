import * as Y from "yjs";
import {
  LOG_HEADER,
  encodeLine,
  encodeUpdate,
  type LogRecord,
} from "./RelayLogCodec";

export interface CompactableDoc {
  /** Vault path encoded into the log line. */
  docId: string;
  doc: Y.Doc;
}

export interface CompactedLog {
  text: string;
  /** Records in `text`, already parsed so callers need not walk it again. */
  records: LogRecord[];
}

/**
 * An empty document encodes to two bytes. Spending a log line on it would
 * make every idle compaction look busy and gain nothing.
 */
export const EMPTY_UPDATE_BYTES = 2;

/**
 * Replace an append-only history with one full-state update per document.
 *
 * Yjs updates are idempotent and commute, so a client that already has the
 * history applies these lines as a no-op; a client that starts from this text
 * rebuilds the same document. The rewrite keeps deletions as tombstones and
 * does not touch the drawing files.
 */
export function buildCompactedLog(
  docs: readonly CompactableDoc[],
  key?: Uint8Array | null,
): CompactedLog {
  const lines = [LOG_HEADER];
  const records: LogRecord[] = [];

  for (const { docId, doc } of docs) {
    const update = Y.encodeStateAsUpdate(doc);
    if (update.length <= EMPTY_UPDATE_BYTES) continue;
    lines.push(encodeLine(docId, update, key));
    records.push({ docId, update, key: encodeUpdate(update) });
  }

  const text = `${lines.join("\n")}\n`;
  return { text, records };
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

/**
 * Prove that the records rebuild every document's struct state before the log
 * is replaced. A snapshot that cannot be replayed into an equal state vector
 * (a truncated update, a record attributed to the wrong drawing) must never
 * reach the shared log, even when a local backup exists: the other device
 * would replay it without knowing anything was lost.
 */
export function verifyCompactedLog(
  records: readonly LogRecord[],
  docs: readonly CompactableDoc[],
): boolean {
  const expected = new Map<string, Uint8Array>();
  for (const { docId, doc } of docs) {
    if (Y.encodeStateAsUpdate(doc).length <= EMPTY_UPDATE_BYTES) continue;
    if (expected.has(docId)) return false;
    expected.set(docId, Y.encodeStateVector(doc));
  }
  if (expected.size !== records.length) return false;

  const covered = new Set<string>();
  for (const record of records) {
    const state = expected.get(record.docId);
    if (!state || covered.has(record.docId)) return false;

    const target = new Y.Doc({ gc: true });
    try {
      Y.applyUpdate(target, record.update);
      if (!bytesEqual(state, Y.encodeStateVector(target))) return false;
    } catch {
      return false;
    } finally {
      target.destroy();
    }
    covered.add(record.docId);
  }
  return covered.size === expected.size;
}
