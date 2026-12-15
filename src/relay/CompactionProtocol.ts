import * as Y from "yjs";

/**
 * Phase 1 of the fenced compaction protocol: document summaries, the unsent
 * set, and the repair delta.
 *
 * A Yjs state vector is not a description of a document. A deletion moves no
 * clock, so two copies that differ by a tombstone have the same state vector.
 * An update whose dependency is missing lives in `pendingStructs` or
 * `pendingDs`, outside the state vector as well. And a later record raises a
 * client's maximum even when an earlier record was lost, so the maximum hides
 * a hole. Every summary here therefore carries the delete set and struct
 * ranges, and a document summary says whether it is resolved.
 *
 * Epochs, acknowledgements and the fenced clear live in ProtocolControl.ts,
 * FencedClear.ts and FencedPeer.ts. Nothing in this module appends a control
 * entry or decides that a clear may run.
 */

/** A half-open range of Yjs clocks: `[clock, clock + len)`. */
export interface ClockRange {
  client: number;
  clock: number;
  len: number;
}

/**
 * What a document or a set of log records carries: the materialised struct
 * extents and the deleted ranges.
 *
 * `ds` may be unsorted while it is being accumulated. Normalize it with
 * `normalizeRanges` before encoding it into a protocol message.
 */
export interface StateSummary {
  /** Client id to the next clock this state holds. */
  sv: Map<number, number>;
  /**
   * The struct clocks this state covers, as ranges. A state vector cannot
   * show a hole: a later record from one client raises the maximum even when
   * an earlier record was lost from the text. Coverage compares these ranges,
   * not the maximum.
   */
  structs: ClockRange[];
  /** Tombstones, possibly with overlapping or adjacent ranges. */
  ds: ClockRange[];
}

/** `S(d)`: what this device's copy of a document holds. */
export interface DocSummary extends StateSummary {
  /**
   * Yjs holds a struct whose dependency is missing. Such a document cannot be
   * acknowledged, because a summary cannot describe the pending struct.
   */
  unresolved: boolean;
}

/** `U(d)`: state this device holds that the log's records do not carry. */
export interface UnsentSet {
  /** Clock ranges this device has materialised and the text does not. */
  structs: ClockRange[];
  /** Deleted ranges the text does not carry. */
  tombstones: ClockRange[];
  /** The document has a pending struct the text cannot describe. */
  unresolved: boolean;
  empty: boolean;
}

interface DecodedDeleteSet {
  clients: Map<number, Array<{ clock: number; len: number }>>;
}

function compareRanges(left: ClockRange, right: ClockRange): number {
  return left.client - right.client || left.clock - right.clock;
}

/** Sort ranges by client and clock and merge overlapping or adjacent ones. */
export function normalizeRanges(
  ranges: Iterable<ClockRange>,
): ClockRange[] {
  const sorted = [...ranges]
    .filter((range) => range.len > 0)
    .sort(compareRanges);
  const merged: ClockRange[] = [];

  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (
      last &&
      last.client === range.client &&
      range.clock <= last.clock + last.len
    ) {
      const end = Math.max(last.clock + last.len, range.clock + range.len);
      last.len = end - last.clock;
    } else {
      merged.push({ ...range });
    }
  }

  return merged;
}

/**
 * The parts of `wanted` that `covered` does not include. Both sides are
 * normalized first, so callers may pass ranges in any order.
 */
export function subtractRanges(
  wanted: readonly ClockRange[],
  covered: readonly ClockRange[],
): ClockRange[] {
  const have = normalizeRanges(covered);
  const missing: ClockRange[] = [];

  for (const range of normalizeRanges(wanted)) {
    let start = range.clock;
    const end = range.clock + range.len;

    for (const other of have) {
      if (other.client !== range.client) continue;
      const otherEnd = other.clock + other.len;
      if (otherEnd <= start) continue;
      if (other.clock >= end) break;
      if (other.clock > start) {
        missing.push({
          client: range.client,
          clock: start,
          len: other.clock - start,
        });
      }
      start = Math.max(start, otherEnd);
      if (start >= end) break;
    }

    if (start < end) {
      missing.push({ client: range.client, clock: start, len: end - start });
    }
  }

  return missing;
}

function rangesFromDeleteSet(ds: DecodedDeleteSet): ClockRange[] {
  const ranges: ClockRange[] = [];
  for (const [client, items] of ds.clients) {
    for (const item of items) {
      ranges.push({ client, clock: item.clock, len: item.len });
    }
  }
  return normalizeRanges(ranges);
}

export function createStateSummary(): StateSummary {
  return { sv: new Map<number, number>(), structs: [], ds: [] };
}

/**
 * `T(record)`: what one log record carries.
 *
 * The struct walk is deliberate. `Y.encodeStateVectorFromUpdate` would be
 * cheaper, but a dependent update has an empty state vector even though its
 * struct is in the record; using it would make a document that later resolves
 * that struct look permanently unsent. `Skip` structs are holes in the update,
 * not state, so they do not raise a clock.
 */
export function summarizeUpdate(update: Uint8Array): StateSummary {
  const decoded = Y.decodeUpdate(update);
  const sv = new Map<number, number>();
  const structs: ClockRange[] = [];

  for (const struct of decoded.structs) {
    if (struct instanceof Y.Skip) continue;
    const end = struct.id.clock + struct.length;
    const current = sv.get(struct.id.client);
    if (current === undefined || end > current) {
      sv.set(struct.id.client, end);
    }
    structs.push({
      client: struct.id.client,
      clock: struct.id.clock,
      len: struct.length,
    });
  }

  return {
    sv,
    structs: normalizeRanges(structs),
    ds: rangesFromDeleteSet(decoded.ds),
  };
}

/**
 * `S(d)`: the summary of what `Y.encodeStateAsUpdate(doc)` would send.
 *
 * The full encode, not `Y.snapshot`, is the reference. A deletion whose struct
 * this document has not seen lives in `pendingDs`; `Y.snapshot(doc).ds` does
 * not include it, while the full update does. Re-encoding is also what makes
 * the summary describe exactly the bytes a snapshot of this document would
 * carry.
 */
export function summarizeDoc(doc: Y.Doc): DocSummary {
  const full = Y.encodeStateAsUpdate(doc);
  const decoded = Y.decodeUpdate(full);
  const sv = Y.decodeStateVector(Y.encodeStateVector(doc));

  // A resolved Yjs document's structs are contiguous from clock 0, so its
  // state vector is exactly the range form. Pending structs are not in `sv`;
  // `unresolved` carries that gap instead.
  const structs: ClockRange[] = [];
  for (const [client, clock] of sv) {
    if (clock > 0) structs.push({ client, clock: 0, len: clock });
  }

  return {
    sv,
    structs: normalizeRanges(structs),
    ds: rangesFromDeleteSet(decoded.ds),
    unresolved: doc.store.pendingStructs !== null,
  };
}

/**
 * Fold `source` into `target`. State vectors take the maximum clock, delete
 * sets are concatenated; normalization is deferred until the set is read.
 */
export function mergeStateSummary(
  target: StateSummary,
  source: StateSummary,
): StateSummary {
  for (const [client, clock] of source.sv) {
    const current = target.sv.get(client);
    if (current === undefined || clock > current) {
      target.sv.set(client, clock);
    }
  }
  if (source.structs.length > 0) target.structs.push(...source.structs);
  if (source.ds.length > 0) target.ds.push(...source.ds);
  return target;
}

/** `U(d)`: everything this device holds that the text does not carry. */
export function unsentSet(
  doc: DocSummary,
  text: StateSummary,
): UnsentSet {
  // Each client's document is contiguous, so the range form is [0, clock).
  // The text may cover a later range and miss an earlier one; subtracting the
  // ranges names that hole even though both state vectors end at the same
  // clock.
  const structs = subtractRanges(doc.structs, text.structs);

  const tombstones = subtractRanges(doc.ds, text.ds);
  const unresolved = doc.unresolved;

  return {
    structs,
    tombstones,
    unresolved,
    empty: structs.length === 0 && tombstones.length === 0 && !unresolved,
  };
}

/**
 * The repair delta: the structs the text lacks, plus the document's full
 * delete set.
 *
 * `Y.encodeStateAsUpdate` always emits the whole delete set, pending parts
 * included, even when the state-vector part is already covered. A lost
 * tombstone therefore produces a small update with no structs that still
 * removes the element wherever it is applied.
 *
 * A dependent record whose dependency is missing can produce an empty update:
 * the pending struct is already in the text, and only the dependency, which
 * this document does not have, could resolve it. Callers must treat an empty
 * update as "nothing to publish", not as a successful repair.
 */
export function repairUpdate(doc: Y.Doc, text: StateSummary): Uint8Array {
  const target = new Map<number, number>(text.sv);
  const covered = normalizeRanges(text.structs);
  const docSv = Y.decodeStateVector(Y.encodeStateVector(doc));

  // A state vector cannot ask for a hole. For a client with one, target the
  // lowest missing clock so the delta re-emits the missing struct and the
  // structs after it; Yjs updates are idempotent, so re-sending covered
  // structs is harmless. A client without a hole keeps its normal maximum.
  for (const [client, clock] of docSv) {
    const gaps = subtractRanges([{ client, clock: 0, len: clock }], covered);
    const first = gaps[0];
    if (first) {
      target.set(client, first.clock);
    } else {
      target.set(client, Math.max(clock, target.get(client) ?? 0));
    }
  }

  return Y.encodeStateAsUpdate(doc, Y.encodeStateVector(target));
}
