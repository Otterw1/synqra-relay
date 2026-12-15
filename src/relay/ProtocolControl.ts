import {
  normalizeRanges,
  subtractRanges,
  type ClockRange,
  type StateSummary,
} from "./CompactionProtocol";

/**
 * Pure protocol primitives for fenced compaction (protocol version 2).
 *
 * Everything here is a deterministic function of the control entries and
 * local document summaries. There is no clock comparison across devices and
 * no hidden coordinator: the roster, the epoch, coverage and the base audit
 * are recomputed from the shared log on every device.
 *
 * Control entries live in the reserved `CONTROL_DOC_ID` document as plain
 * objects in `Y.Array("log")`, so the line grammar stays unchanged. Invalid
 * entries are ignored and counted, never interpreted.
 */

export const PROTOCOL_VERSION = 2;
export const CONTROL_ARRAY_KEY = "log";
export const ROSTER_CAP = 16;
export const EPOCH_CAP = 2_147_483_647;
export const EPOCH_PRUNE_KEEP = 64;

export const DEFAULT_CLEAR_LEASE_MS = 15_000;
export const DEFAULT_ACK_GRACE_MS = 10_000;
export const DEFAULT_CLEAR_FREEZE_MS = 30_000;
export const DEFAULT_SETTLE_MS = 750;
export const DEFAULT_PUBLISH_TIMEOUT_MS = 3_000;

/** `[docId, sr, ds]`; `sr` and `ds` are flat `[client, clock, len, ...]`. */
export type DocWireSummary = [string, number[], number[]];

export interface HelloEntry {
  k: "h";
  v: 2;
  d: string;
  s: string;
  t: number;
}

export interface ProposalEntry {
  k: "p";
  v: 2;
  e: number;
  n: string;
  d: string;
  s: string;
  l: number;
  t: number;
}

export type AckRefusal = "unsent" | "unresolved";

export interface AckEntry {
  k: "a";
  v: 2;
  e: number;
  n: string;
  d: string;
  s: string;
  t: number;
  /** Present on a refusal; `x` is absent then. */
  w?: AckRefusal;
  /** Present on a successful acknowledgement; absent on a refusal. */
  x?: DocWireSummary[];
}

export interface EpochEntry {
  k: "e";
  v: 2;
  e: number;
  p: number;
  n: string;
  d: string;
  r: string[];
  c: DocWireSummary[];
  o: string[];
  t: number;
}

export interface RetireEntry {
  k: "r";
  v: 2;
  e: number;
  d: string;
  x: string;
  t: number;
}

export type ControlEntry =
  | HelloEntry
  | ProposalEntry
  | AckEntry
  | EpochEntry
  | RetireEntry;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBase64Text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 400;
}

function isCount(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= EPOCH_CAP
  );
}

/** Yjs client ids are 32-bit unsigned, and clocks fit a safe integer. */
const CLIENT_CAP = 0xffff_ffff;

function isClientId(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= CLIENT_CAP
  );
}

function isClockValue(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}

function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function validFlatRanges(value: unknown): value is number[] {
  if (!Array.isArray(value) || value.length % 3 !== 0) return false;
  for (let index = 0; index < value.length; index += 3) {
    const client = value[index];
    const clock = value[index + 1];
    const len = value[index + 2];
    if (!isClientId(client) || !isClockValue(clock) || !isClockValue(len)) {
      return false;
    }
    if (len === 0) return false;
  }
  return true;
}

function validWireSummary(value: unknown): value is DocWireSummary {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    typeof value[0] === "string" &&
    value[0].length > 0 &&
    value[0].length <= 1000 &&
    validFlatRanges(value[1]) &&
    validFlatRanges(value[2])
  );
}

function validWireList(value: unknown): value is DocWireSummary[] {
  return (
    Array.isArray(value) &&
    value.length <= 4096 &&
    value.every((item) => validWireSummary(item))
  );
}

function validStringList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= ROSTER_CAP * 4 &&
    value.every((item) => typeof item === "string" && item.length > 0)
  );
}

/**
 * Validate one control entry. Returns null for anything with a missing field,
 * a wrong type, an unknown kind or an unknown protocol version.
 */
export function parseControlEntry(raw: unknown): ControlEntry | null {
  if (!isRecord(raw)) return null;
  if (raw.v !== PROTOCOL_VERSION) return null;
  if (typeof raw.d !== "string" || raw.d.length === 0 || raw.d.length > 200) {
    return null;
  }
  if (!isTime(raw.t)) return null;

  switch (raw.k) {
    case "h": {
      if (typeof raw.s !== "string" || raw.s.length === 0) return null;
      return { k: "h", v: 2, d: raw.d, s: raw.s, t: raw.t };
    }
    case "p": {
      if (!isCount(raw.e)) return null;
      if (!isBase64Text(raw.n)) return null;
      if (typeof raw.s !== "string" || raw.s.length === 0) return null;
      if (
        typeof raw.l !== "number" ||
        !Number.isFinite(raw.l) ||
        raw.l <= 0 ||
        raw.l > 600_000
      ) {
        return null;
      }
      return {
        k: "p",
        v: 2,
        e: raw.e,
        n: raw.n,
        d: raw.d,
        s: raw.s,
        l: raw.l,
        t: raw.t,
      };
    }
    case "a": {
      if (!isCount(raw.e)) return null;
      if (!isBase64Text(raw.n)) return null;
      if (typeof raw.s !== "string" || raw.s.length === 0) return null;
      const hasW = raw.w !== undefined;
      const hasX = raw.x !== undefined;
      if (hasW === hasX) return null;
      if (hasW) {
        if (raw.w !== "unsent" && raw.w !== "unresolved") return null;
        return {
          k: "a",
          v: 2,
          e: raw.e,
          n: raw.n,
          d: raw.d,
          s: raw.s,
          w: raw.w,
          t: raw.t,
        };
      }
      if (!validWireList(raw.x)) return null;
      return {
        k: "a",
        v: 2,
        e: raw.e,
        n: raw.n,
        d: raw.d,
        s: raw.s,
        x: raw.x as DocWireSummary[],
        t: raw.t,
      };
    }
    case "e": {
      if (!isCount(raw.e) || !isCount(raw.p)) return null;
      if (!isBase64Text(raw.n)) return null;
      if (!validStringList(raw.r) || !validStringList(raw.o)) return null;
      if (!validWireList(raw.c)) return null;
      return {
        k: "e",
        v: 2,
        e: raw.e,
        p: raw.p,
        n: raw.n,
        d: raw.d,
        r: raw.r as string[],
        c: raw.c as DocWireSummary[],
        o: raw.o as string[],
        t: raw.t,
      };
    }
    case "r": {
      if (!isCount(raw.e)) return null;
      if (typeof raw.x !== "string" || raw.x.length === 0) return null;
      return { k: "r", v: 2, e: raw.e, d: raw.d, x: raw.x, t: raw.t };
    }
    default:
      return null;
  }
}

export interface ParsedControl {
  entries: ControlEntry[];
  /** Entries rejected by shape validation. Nonzero means a bug or a bad writer. */
  ignored: number;
}

/** Parse the raw values of the control document's `log` array. */
export function parseControlEntries(rawEntries: readonly unknown[]): ParsedControl {
  const entries: ControlEntry[] = [];
  let ignored = 0;
  for (const raw of rawEntries) {
    const entry = parseControlEntry(raw);
    if (entry) entries.push(entry);
    else ignored += 1;
  }
  return { entries, ignored };
}

export function rangesToFlat(ranges: readonly ClockRange[]): number[] {
  const flat: number[] = [];
  for (const range of normalizeRanges(ranges)) {
    flat.push(range.client, range.clock, range.len);
  }
  return flat;
}

export function flatToRanges(flat: readonly number[]): ClockRange[] {
  const ranges: ClockRange[] = [];
  for (let index = 0; index + 2 < flat.length; index += 3) {
    ranges.push({
      client: flat[index] ?? 0,
      clock: flat[index + 1] ?? 0,
      len: flat[index + 2] ?? 0,
    });
  }
  return normalizeRanges(ranges);
}

/** Flatten one document summary into the ack/epoch wire form. */
export function summaryToWire(
  docId: string,
  summary: StateSummary,
): DocWireSummary {
  return [docId, rangesToFlat(summary.structs), rangesToFlat(summary.ds)];
}

/** Rebuild a `StateSummary` from a validated wire summary. */
export function wireToSummary(wire: DocWireSummary): {
  docId: string;
  summary: StateSummary;
} {
  const structs = flatToRanges(wire[1]);
  const ds = flatToRanges(wire[2]);
  const sv = new Map<number, number>();
  for (const range of structs) {
    const end = range.clock + range.len;
    const current = sv.get(range.client);
    if (current === undefined || end > current) sv.set(range.client, end);
  }
  return { docId: wire[0], summary: { sv, structs, ds } };
}

export function wireSummariesToMap(
  wires: readonly DocWireSummary[],
): Map<string, StateSummary> {
  const map = new Map<string, StateSummary>();
  for (const wire of wires) {
    const parsed = wireToSummary(wire);
    map.set(parsed.docId, parsed.summary);
  }
  return map;
}

export function summariesToWire(
  states: readonly { docId: string; summary: StateSummary }[],
): DocWireSummary[] {
  return states.map((state) => summaryToWire(state.docId, state.summary));
}

export interface EpochInfo {
  epoch: number;
  entry: EpochEntry | null;
  parent: number | null;
}

/**
 * The current epoch: the maximum `e` over every epoch entry. Concurrent clears
 * can write the same `e`, so a tie is broken by the lexicographically smallest
 * nonce. Every device computes the same winner from the same entries.
 */
export function currentEpoch(entries: readonly ControlEntry[]): EpochInfo {
  let winner: EpochEntry | null = null;
  for (const entry of entries) {
    if (entry.k !== "e") continue;
    if (
      !winner ||
      entry.e > winner.e ||
      (entry.e === winner.e && entry.n < winner.n)
    ) {
      winner = entry;
    }
  }
  return {
    epoch: winner?.e ?? 0,
    entry: winner,
    parent: winner?.p ?? null,
  };
}

export interface Roster {
  devices: string[];
  overflow: boolean;
}

/**
 * Fold the control entries into the roster: hello, ack and epoch add their
 * author (an epoch also adds everyone it says it waited for); retire removes a
 * device. A later hello adds a retired device back.
 */
export function rosterFromEntries(
  entries: readonly ControlEntry[],
  cap = ROSTER_CAP,
): Roster {
  const devices = new Set<string>();
  for (const entry of entries) {
    switch (entry.k) {
      case "h":
      case "a":
        devices.add(entry.d);
        break;
      case "e":
        devices.add(entry.d);
        for (const id of entry.r) devices.add(id);
        break;
      case "r":
        devices.delete(entry.x);
        break;
      case "p":
        break;
    }
  }
  const list = [...devices];
  return { devices: list, overflow: list.length > cap };
}

/** Short display form of a device id. */
export function shortDeviceId(deviceId: string): string {
  return deviceId.length <= 8 ? deviceId : deviceId.slice(0, 8);
}

export interface DeviceStatus {
  deviceId: string;
  lastEpoch: number;
  lastSeen: number | null;
}

/**
 * Roster devices with the highest epoch and latest display time seen in the
 * control entries. Used by the settings panel and diagnostics.
 */
export function deviceStatuses(
  entries: readonly ControlEntry[],
): DeviceStatus[] {
  const seen = new Map<string, DeviceStatus>();
  const note = (deviceId: string, epoch: number, time: number | null): void => {
    const current = seen.get(deviceId) ?? {
      deviceId,
      lastEpoch: 0,
      lastSeen: null,
    };
    if (epoch > current.lastEpoch) current.lastEpoch = epoch;
    if (time !== null && (current.lastSeen === null || time > current.lastSeen)) {
      current.lastSeen = time;
    }
    seen.set(deviceId, current);
  };

  for (const entry of entries) {
    switch (entry.k) {
      case "h":
        note(entry.d, 0, entry.t);
        break;
      case "p":
        note(entry.d, entry.e, entry.t);
        break;
      case "a":
        note(entry.d, entry.e, entry.t);
        break;
      case "e":
        note(entry.d, entry.e, entry.t);
        for (const id of entry.r) note(id, entry.e, null);
        break;
      case "r":
        break;
    }
  }

  const roster = rosterFromEntries(entries).devices;
  const ordered: DeviceStatus[] = [];
  for (const id of roster) {
    const status = seen.get(id);
    if (status) ordered.push(status);
    else ordered.push({ deviceId: id, lastEpoch: 0, lastSeen: null });
  }
  return ordered;
}

export function proposalsFor(
  entries: readonly ControlEntry[],
  epoch: number,
): ProposalEntry[] {
  return entries.filter(
    (entry): entry is ProposalEntry =>
      entry.k === "p" && entry.e === epoch,
  );
}

export function acksFor(
  entries: readonly ControlEntry[],
  epoch: number,
  nonce: string,
): AckEntry[] {
  return entries.filter(
    (entry): entry is AckEntry =>
      entry.k === "a" && entry.e === epoch && entry.n === nonce,
  );
}

/** True when `cover` contains every struct range and tombstone `needed` has. */
export function summaryCovers(
  cover: StateSummary,
  needed: StateSummary,
): boolean {
  return (
    subtractRanges(needed.structs, cover.structs).length === 0 &&
    subtractRanges(needed.ds, cover.ds).length === 0
  );
}

/**
 * A usable ack is one for this nonce with no refusal whose reported summaries
 * the given documents cover. A refusal (`w`) is never usable.
 */
export function ackUsable(
  summaries: ReadonlyMap<string, StateSummary>,
  ack: AckEntry,
): boolean {
  if (ack.w !== undefined || !ack.x) return false;
  for (const wire of ack.x) {
    const parsed = wireToSummary(wire);
    const current = summaries.get(parsed.docId);
    if (!current) return false;
    if (!summaryCovers(current, parsed.summary)) return false;
  }
  return true;
}

function describeMissingRanges(ranges: readonly ClockRange[]): string {
  return ranges
    .map((range) => {
      const end = range.clock + range.len - 1;
      return range.len === 1
        ? `client ${range.client} clock ${range.clock}`
        : `client ${range.client} clocks ${range.clock}..${end}`;
    })
    .join(", ");
}

/**
 * Coverage test (§8). Returns null when every ack is covered by `summaries`,
 * otherwise a plain-English reason naming the device and clock range.
 */
export function coverageProblem(
  summaries: ReadonlyMap<string, StateSummary>,
  acks: readonly AckEntry[],
): string | null {
  for (const ack of acks) {
    if (ack.w !== undefined) {
      return `device ${ack.d} cannot acknowledge (${ack.w})`;
    }
    if (!ack.x) return `device ${ack.d} sent an ack without summaries`;
    for (const wire of ack.x) {
      const parsed = wireToSummary(wire);
      const current = summaries.get(parsed.docId);
      if (!current) {
        return `device ${ack.d} has a document this device lacks: ${parsed.docId}`;
      }
      const missingStructs = subtractRanges(
        parsed.summary.structs,
        current.structs,
      );
      if (missingStructs.length > 0) {
        return `waiting for ${ack.d}: ${describeMissingRanges(missingStructs)} in ${parsed.docId}`;
      }
      const missingDs = subtractRanges(parsed.summary.ds, current.ds);
      if (missingDs.length > 0) {
        return `waiting for ${ack.d}: deleted ${describeMissingRanges(missingDs)} in ${parsed.docId}`;
      }
    }
  }
  return null;
}

/**
 * Base audit (§7.3, I7): the snapshot must cover the `c` claim of every epoch
 * entry still in the text. Returns null when covered.
 */
export function baseAuditProblem(
  summaries: ReadonlyMap<string, StateSummary>,
  epochEntries: readonly EpochEntry[],
): string | null {
  for (const entry of epochEntries) {
    for (const wire of entry.c) {
      const parsed = wireToSummary(wire);
      const current = summaries.get(parsed.docId);
      if (!current) {
        return `epoch ${entry.e} needs document ${parsed.docId}, which this device does not hold`;
      }
      const missingStructs = subtractRanges(
        parsed.summary.structs,
        current.structs,
      );
      if (missingStructs.length > 0) {
        return `epoch ${entry.e} needs ${describeMissingRanges(missingStructs)} in ${parsed.docId}`;
      }
      const missingDs = subtractRanges(parsed.summary.ds, current.ds);
      if (missingDs.length > 0) {
        return `epoch ${entry.e} needs deleted ${describeMissingRanges(missingDs)} in ${parsed.docId}`;
      }
    }
  }
  return null;
}

/**
 * Entries kept when a clear prunes the control document (§4.5): the newest
 * hello per device, the acks and proposals of the last two epochs (including
 * the new epoch `newEpoch`), at most 64 epoch entries, and every retire entry.
 * Retire stays because it is what keeps a forgotten device out of the roster.
 */
export function pruneControlEntries(
  entries: readonly ControlEntry[],
  newEpoch: number,
): ControlEntry[] {
  const newestHello = new Map<string, number>();
  entries.forEach((entry, index) => {
    if (entry.k === "h") newestHello.set(entry.d, index);
  });

  const epochs = entries
    .map((entry, index) => ({ entry, index }))
    .filter(
      (item): item is { entry: EpochEntry; index: number } =>
        item.entry.k === "e",
    );
  const keepEpochIndexes = new Set<number>();
  const epochStart = Math.max(0, epochs.length - EPOCH_PRUNE_KEEP);
  for (let index = epochStart; index < epochs.length; index += 1) {
    const item = epochs[index];
    if (item) keepEpochIndexes.add(item.index);
  }

  const kept: ControlEntry[] = [];
  entries.forEach((entry, index) => {
    switch (entry.k) {
      case "h":
        if (newestHello.get(entry.d) === index) kept.push(entry);
        break;
      case "p":
      case "a":
        if (entry.e >= newEpoch - 1 && entry.e <= newEpoch) kept.push(entry);
        break;
      case "e":
        if (keepEpochIndexes.has(index)) kept.push(entry);
        break;
      case "r":
        kept.push(entry);
        break;
    }
  });
  return kept;
}
