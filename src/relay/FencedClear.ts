import type * as Y from "yjs";
import type { StateSummary } from "./CompactionProtocol";
import {
  acksFor,
  ackUsable,
  baseAuditProblem,
  coverageProblem,
  currentEpoch,
  parseControlEntries,
  pruneControlEntries,
  rosterFromEntries,
  summariesToWire,
  type AckEntry,
  type ControlEntry,
  type EpochEntry,
} from "./ProtocolControl";
import { isControlDoc } from "./RelayLogCodec";
import type {
  CompactionOutcome,
  DocumentState,
  RelayTransport,
} from "./RelayTransport";

/**
 * The fenced clear flow (§7.3 of docs/compaction-protocol.md):
 * repair local history, settle, propose, wait for acknowledgements, check
 * coverage, audit older epochs, then compact with a new epoch entry inside
 * the snapshot.
 *
 * This module owns no timers of its own beyond injected sleep calls, so the
 * whole flow runs against two in-memory transports in unit tests.
 */

export type FencedClearOutcome =
  | CompactionOutcome
  | "refused-unsent"
  | "refused-unresolved"
  | "refused-unacked"
  | "refused-audit"
  | "refused-locked"
  | "refused-roster-full";

export interface FencedProgress {
  phase: "idle" | "settling" | "collecting" | "clearing" | "done";
  startedAt: number | null;
  nonce: string | null;
  acknowledged: number;
  expected: number;
}

export interface FencedClearOptions {
  deviceId: string;
  sessionId: string;
  manual: boolean;
  /** Highest epoch this device remembers for this log; guards rollbacks. */
  rememberedEpoch?: number;
  leaseMs: number;
  graceMs: number;
  freezeMs: number;
  settleMs: number;
  /** Fixed nonce for tests; normally generated here. */
  nonce?: string;
  /** Writes and verifies a local backup of the log text before replacement. */
  beforeReplace: (original: string) => Promise<void>;
  /** Present for a manual clear only; asks the user to clear without a peer. */
  confirmOverride?: (
    ignored: string[],
    detail: string,
  ) => Promise<boolean>;
  onProgress?: (progress: FencedProgress) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface FencedClearResult {
  outcome: FencedClearOutcome;
  epoch?: number;
  overridden?: string[];
  refusedDevices?: string[];
  detail?: string;
}

function randomToken(length: number): string {
  const bytes = new Uint8Array(Math.ceil((length * 3) / 4));
  globalThis.crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "")
    .slice(0, length);
}

function dataStates(transport: RelayTransport): DocumentState[] {
  return transport.documentStates().filter(
    (state) => !isControlDoc(state.docId),
  );
}

function summariesOf(transport: RelayTransport): Map<string, StateSummary> {
  const map = new Map<string, StateSummary>();
  for (const state of dataStates(transport)) {
    map.set(state.docId, state.summary);
  }
  return map;
}

async function waitForQuiet(
  transport: RelayTransport,
  options: FencedClearOptions,
  now: () => number,
  sleep: (ms: number) => Promise<void>,
): Promise<boolean> {
  const deadline = now() + options.settleMs + 1000;
  let lastText = transport.currentText();
  let stableSince = now();

  while (now() < deadline) {
    const text = transport.currentText();
    if (text !== lastText) {
      lastText = text;
      stableSince = now();
    }
    if (
      !transport.hasDataInFlight() &&
      now() - stableSince >= options.settleMs
    ) {
      return true;
    }
    const remaining = Math.max(1, deadline - now());
    await sleep(
      Math.max(1, Math.min(25, options.settleMs > 0 ? 25 : 1, remaining)),
    );
  }
  return false;
}

/**
 * Run one fenced clear. The caller has already checked that the view is open
 * and that a manual clear is allowed to ask for an override when needed.
 *
 * A single-device roster skips the proposal and the wait; the nonce still
 * names the epoch entry.
 */
export async function runFencedClear(
  transport: RelayTransport,
  options: FencedClearOptions,
): Promise<FencedClearResult> {
  const now = options.now ?? (() => performance.now());
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const nonce = options.nonce ?? randomToken(12);
  let progress: FencedProgress = {
    phase: "settling",
    startedAt: null,
    nonce: null,
    acknowledged: 0,
    expected: 0,
  };
  const report = (next: Partial<FencedProgress>): void => {
    progress = { ...progress, ...next };
    options.onProgress?.({ ...progress });
  };

  const stats = transport.stats();
  if (!stats.sinkOpen || !stats.loaded) {
    return { outcome: "unavailable" };
  }
  if ((stats.locked ?? 0) > 0) {
    return { outcome: "refused-locked" };
  }

  let frozenByUs = false;
  try {
    // Local preconditions: everything this device holds must be in the text
    // (or written again by the repair pass) before a clear may start.
    transport.flushNow();
    transport.repair({ force: true });
    let states = dataStates(transport);
    const unresolved = states.filter((state) => state.unsent.unresolved);
    if (unresolved.length > 0) {
      return {
        outcome: "refused-unresolved",
        detail: unresolved.map((state) => state.docId).join(", "),
      };
    }
    const unsent = states.filter((state) => !state.unsent.empty);
    if (unsent.length > 0) {
      return {
        outcome: "refused-unsent",
        detail: unsent.map((state) => state.docId).join(", "),
      };
    }

    let parsed = parseControlEntries(transport.controlEntries());
    let info = currentEpoch(parsed.entries);
    if (info.entry !== null && transport.isCompactSnapshot()) {
      return { outcome: "already-compact" };
    }
    let roster = rosterFromEntries(parsed.entries);
    if (roster.overflow) {
      return { outcome: "refused-roster-full" };
    }

    if (!(await waitForQuiet(transport, options, now, sleep))) {
      return { outcome: "busy", detail: "the log did not settle" };
    }

    // Re-read after the wait: another device may have written an epoch entry.
    transport.flushNow();
    transport.repair({ force: true });
    states = dataStates(transport);
    const stillUnresolved = states.filter((state) => state.unsent.unresolved);
    if (stillUnresolved.length > 0) {
      return {
        outcome: "refused-unresolved",
        detail: stillUnresolved.map((state) => state.docId).join(", "),
      };
    }
    const stillUnsent = states.filter((state) => !state.unsent.empty);
    if (stillUnsent.length > 0) {
      return {
        outcome: "refused-unsent",
        detail: stillUnsent.map((state) => state.docId).join(", "),
      };
    }

    parsed = parseControlEntries(transport.controlEntries());
    info = currentEpoch(parsed.entries);
    roster = rosterFromEntries(parsed.entries);
    if (roster.overflow) {
      return { outcome: "refused-roster-full" };
    }
    if (info.entry !== null && transport.isCompactSnapshot()) {
      return { outcome: "already-compact" };
    }

    const others = roster.devices.filter((id) => id !== options.deviceId);
    // Peers only answer a proposal at the epoch their text carries. A manual
    // clear of an older log still jumps the new epoch above what this device
    // remembers, so the stale copy cannot win later.
    const proposalEpoch = info.epoch;
    const newEpoch = Math.max(info.epoch, options.rememberedEpoch ?? 0) + 1;
    let overridden: string[] = [];

    if (others.length > 0) {
      const startedAt = now();
      const deadline = startedAt + options.leaseMs + options.graceMs;
      // Hold this device's own data appends until the epoch entry exists.
      transport.setFrozen(
        now() + options.leaseMs + options.graceMs + 1000,
        proposalEpoch,
      );
      frozenByUs = true;
      transport.appendControl({
        k: "p",
        v: 2,
        e: proposalEpoch,
        n: nonce,
        d: options.deviceId,
        s: options.sessionId,
        l: options.leaseMs,
        t: Date.now(),
      });
      report({
        phase: "collecting",
        startedAt,
        nonce,
        acknowledged: 0,
        expected: others.length,
      });

      while (now() < deadline) {
        const current = parseControlEntries(transport.controlEntries()).entries;
        const acks = acksFor(current, proposalEpoch, nonce).filter(
          (ack) => ack.d !== options.deviceId,
        );
        const latest = new Map<string, AckEntry>();
        for (const ack of acks) latest.set(ack.d, ack);
        const currentSummaries = summariesOf(transport);
        const usable = others.filter((id) => {
          const ack = latest.get(id);
          return ack !== undefined && ackUsable(currentSummaries, ack);
        });
        report({ acknowledged: usable.length });
        if (usable.length === others.length) break;
        await sleep(Math.max(1, Math.min(25, deadline - now())));
      }

      const current = parseControlEntries(transport.controlEntries()).entries;
      const acks = acksFor(current, proposalEpoch, nonce).filter(
        (ack) => ack.d !== options.deviceId,
      );
      const latest = new Map<string, AckEntry>();
      for (const ack of acks) latest.set(ack.d, ack);
      const currentSummaries = summariesOf(transport);
      const missing = others.filter((id) => {
        const ack = latest.get(id);
        return !ack || !ackUsable(currentSummaries, ack);
      });
      report({ acknowledged: others.length - missing.length });
      if (missing.length > 0) {
        const relevantAcks = [...latest.values()].filter((ack) =>
          others.includes(ack.d),
        );
        const detail =
          coverageProblem(currentSummaries, relevantAcks) ??
          `no acknowledgement from ${missing.join(", ")}`;
        let allowed = false;
        if (options.manual && options.confirmOverride) {
          allowed = await options.confirmOverride(missing, detail);
        }
        if (!allowed) {
          return {
            outcome: "refused-unacked",
            refusedDevices: missing,
            detail,
          };
        }
        overridden = missing;
      }
    }

    report({ phase: "clearing" });

    parsed = parseControlEntries(transport.controlEntries());
    const auditEntries = parsed.entries.filter(
      (entry): entry is EpochEntry => entry.k === "e",
    );
    const audit = baseAuditProblem(summariesOf(transport), auditEntries);
    if (audit !== null) {
      return { outcome: "refused-audit", detail: audit };
    }

    const candidateSummaries = dataStates(transport).map((state) => ({
      docId: state.docId,
      summary: state.summary,
    }));
    const epochEntry: EpochEntry = {
      k: "e",
      v: 2,
      e: newEpoch,
      p: proposalEpoch,
      n: nonce,
      d: options.deviceId,
      r: roster.devices,
      c: summariesToWire(candidateSummaries),
      o: overridden,
      t: Date.now(),
    };

    const outcome = await transport.compact({
      beforeReplace: options.beforeReplace,
      fenced: true,
      prepareControl: (log: Y.Array<unknown>) => {
        const live = parseControlEntries(log.toArray()).entries;
        const kept: ControlEntry[] = pruneControlEntries(live, newEpoch);
        log.delete(0, log.length);
        log.push([...kept, epochEntry]);
      },
    });

    if (outcome === "compacted") {
      report({ phase: "done" });
      return { outcome, epoch: newEpoch, overridden };
    }
    return {
      outcome,
      overridden,
      detail:
        outcome === "already-compact"
          ? undefined
          : "the compacted log was not put in place",
    };
  } finally {
    if (frozenByUs) {
      transport.setFrozen(null);
      transport.flushNow();
    }
    report({ phase: "idle", startedAt: null, nonce: null });
  }
}
