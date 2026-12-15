import * as Y from "yjs";
import { mergeLogText } from "./CompactionBackup";
import {
  CONTROL_ARRAY_KEY,
  currentEpoch,
  parseControlEntries,
  type ControlEntry,
} from "./ProtocolControl";
import {
  createStateSummary,
  mergeStateSummary,
  repairUpdate,
  summarizeDoc,
  summarizeUpdate,
  unsentSet,
  type DocSummary,
  type StateSummary,
  type UnsentSet,
} from "./CompactionProtocol";
import {
  EMPTY_UPDATE_BYTES,
  buildCompactedLog,
  verifyCompactedLog,
  type CompactableDoc,
} from "./LogCompaction";
import {
  CONTROL_DOC_ID,
  encodeLine,
  encodeUpdate,
  isControlDoc,
  parseLog,
  planReplay,
  type LogRecord,
} from "./RelayLogCodec";
import {
  decodeJournalUpdate,
  type JournalEntry,
} from "./UnsentJournal";

export interface DocHandle {
  doc: Y.Doc;
  text: Y.Text;
}

export interface TransportSink {
  /** Append one complete log line. The sink adds the line break. */
  append(line: string): void;
  /** Replace the whole log text after a compaction; false when not loaded. */
  replace(text: string): boolean;
  isOpen(): boolean;
  /** Current in-memory log text; used to confirm that a line survived. */
  text(): string;
}

export type CompactionOutcome =
  | "compacted"
  | "already-compact"
  | "busy"
  | "unavailable"
  | "locked"
  | "backup-failed"
  | "verification-failed"
  | "rolled-back"
  | "rollback-failed";

export interface CompactionOptions {
  /**
   * Receives the current log text and must resolve only after a verified copy
   * is stored. Throwing aborts before anything is replaced.
   */
  beforeReplace?: (original: string) => Promise<void>;
  /**
   * Fenced clear: pending local edits are absorbed into the snapshot, and
   * only outbox lines or unconfirmed data lines count as busy.
   */
  fenced?: boolean;
  /**
   * Runs inside the control document's transaction right before the snapshot
   * is encoded (protocol prune plus the new epoch entry).
   */
  prepareControl?: (log: Y.Array<unknown>) => void;
}

export type RestoreOutcome =
  | "restored"
  | "already-present"
  /** The backup has no record that can be applied. */
  | "unreadable"
  | "busy"
  | "unavailable"
  | "locked"
  | "backup-failed"
  | "rolled-back"
  | "rollback-failed";

export interface RestoreOptions {
  /** Same contract as `CompactionOptions.beforeReplace`. */
  beforeReplace?: (current: string) => Promise<void>;
}

export interface RestoreResult {
  outcome: RestoreOutcome;
  /** Valid backup records appended to the log. */
  added: number;
  /** Unreadable backup lines that could not be restored. */
  skipped: number;
}

type ReplacementOutcome =
  | "replaced"
  | "unavailable"
  | "rolled-back"
  | "rollback-failed";

export interface TransportStats {
  /** Drawings in the session, excluding the reserved control document. */
  docs: number;
  pending: number;
  lines: number;
  applied: number;
  skipped: number;
  retries: number;
  dropped: number;
  repaired: number;
  stuckRepairs: number;
  loaded: boolean;
  sinkOpen: boolean;
  /** Approximate log text size, for the size warning and diagnostics. */
  bytes?: number;
  /** Encrypted lines this session's key could not decrypt. */
  locked?: number;
  frozen?: boolean;
}

/** One drawing's line in the diagnostics report. */
export interface DocumentReport {
  docId: string;
  records: number;
  bytes: number;
  unsentStructs: number;
  unsentTombstones: number;
  unresolved: boolean;
  stuck: boolean;
}

/** `S(d)` and `U(d)` for one document, for diagnostics and tests. */
export interface DocumentState {
  docId: string;
  summary: DocSummary;
  unsent: UnsentSet;
}

export type RepairFailure = "unresolved" | "unconfirmed";

export interface RepairOptions {
  /** Ignore the per-document backoff; used by an ack or a manual check. */
  force?: boolean;
}

export interface RepairResult {
  /** Documents whose delta was appended and confirmed in the view. */
  published: string[];
  /** Documents that still have state the text does not carry. */
  unsent: string[];
  /** Documents whose repair budget was exhausted; they are not retried. */
  stuck: string[];
  /** Documents skipped because of backoff, a closed view or a pending batch. */
  deferred: number;
}

interface Waiter {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface OutboxLine {
  line: string;
  key: string | null;
  docId: string | null;
}

interface RepairState {
  /** Local monotonic time before which the next attempt is deferred. */
  nextAt: number;
  /** Timestamps of failed attempts inside the attempt window. */
  attempts: number[];
  /** The attempt budget was exhausted; the document is not retried. */
  stuck: boolean;
}

interface UnconfirmedLine {
  line: string;
  /** Document the line belongs to; null for a retried outbox line. */
  docId: string | null;
  attempts: number;
  checks: number;
  /** One immediate re-append per line; the timer handles the rest. */
  fastRetried: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

const REMOTE_ORIGIN = "remote";
const MAX_SEEN_KEYS = 20_000;
const MAX_RETRIES = 3;
/** Give Relay's resync a beat to finish before re-appending a lost line. */
const LOST_LINE_RETRY_MS = 100;
/** Let a fresh batch flush and its line settle before checking for repairs. */
const REPAIR_QUIET_MS = 1200;
const REPAIR_BACKOFF_MS = 5000;
const REPAIR_ATTEMPT_WINDOW_MS = 60_000;
const REPAIR_MAX_ATTEMPTS = 3;

/**
 * Per-document Yjs documents whose updates travel through a Relay-synced text
 * view instead of a WebSocket.
 *
 * Relay patches the transport view's `requestSave` and calls its
 * `setViewData` with the merged text. This class is the other half: it turns
 * local Yjs updates into log lines, and log lines back into Yjs updates.
 *
 * Nothing here talks to Relay directly. The view is the only Relay-facing
 * piece, which keeps this module testable without Obsidian.
 */
export class RelayTransport {
  private readonly docs = new Map<string, DocHandle>();
  private readonly pending = new Map<string, Uint8Array[]>();
  private readonly seen = new Map<string, Set<string>>();
  private readonly outbox: OutboxLine[] = [];
  private readonly unconfirmed = new Map<string, UnconfirmedLine>();
  private readonly corrupt = new Map<string, Set<string>>();
  private readonly waiters: Waiter[] = [];
  private readonly textSummaries = new Map<string, StateSummary>();
  private readonly recordSummaries = new Map<string, StateSummary | null>();
  private readonly repairStates = new Map<string, RepairState>();
  private readonly warnedRepair = new Set<string>();

  private sink: TransportSink | null = null;
  private sourcePath: string | null = null;
  /** The last ingested view text, used to parse only a newly appended suffix. */
  private lastText = "";
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private lostLineTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;
  private logKey: Uint8Array | null = null;
  private locked = 0;
  private frozenUntil: number | null = null;
  private frozenBaseEpoch: number | null = null;
  private freezeTimer: ReturnType<typeof setTimeout> | null = null;

  private lineCount = 0;
  private applied = 0;
  private skipped = 0;
  private retries = 0;
  private dropped = 0;
  private repairCount = 0;
  private stuckRepairs = 0;
  private repairCheckTimer: ReturnType<typeof setTimeout> | null = null;
  private repairNeeded = false;
  private loaded = false;

  /**
   * Called once per document whose unsent history cannot be published. The
   * transport has no UI, so the plugin turns this into a notice.
   */
  onRepairStuck: ((docId: string, reason: RepairFailure) => void) | null = null;
  /** A local (non-control) update was queued; the journal persists it. */
  onLocalQueued:
    | ((docId: string, key: string, update: Uint8Array) => void)
    | null = null;
  /** These record keys are present in the ingested log text. */
  onRecordConfirmed: ((keys: readonly string[]) => void) | null = null;
  /** A compaction replaced the log; journaled updates are now inside it. */
  onCompacted: (() => void) | null = null;
  /** The transport log finished its initial load. */
  onLoaded: (() => void) | null = null;
  /** Control entries or the epoch changed; the protocol layer reacts. */
  onProtocolChange: (() => void) | null = null;

  constructor(
    private readonly batchMs = 50,
    private readonly retryMs = 1500,
    private readonly repairQuietMs = REPAIR_QUIET_MS,
  ) {}

  /** A copy of the session documents, for full-state log compaction. */
  documents(): CompactableDoc[] {
    const docs: CompactableDoc[] = [];
    for (const [docId, handle] of this.docs) {
      docs.push({ docId, doc: handle.doc });
    }
    return docs;
  }

  /** `S(d)` and `U(d)` for every document this session holds. */
  documentStates(): DocumentState[] {
    const states: DocumentState[] = [];
    for (const docId of this.docs.keys()) {
      const state = this.documentState(docId);
      if (state) states.push(state);
    }
    return states;
  }

  /** `S(d)` and `U(d)` for one document, or null when it is not loaded. */
  documentState(docId: string): DocumentState | null {
    const handle = this.docs.get(docId);
    if (!handle) return null;
    const summary = summarizeDoc(handle.doc);
    const text = this.textSummaries.get(docId) ?? createStateSummary();
    return { docId, summary, unsent: unsentSet(summary, text) };
  }

  /**
   * Publish a delta for every document whose state the log does not carry.
   *
   * One `Y.encodeStateAsUpdate` against the text's summary is the whole pass.
   * It does not run while the view is closed, and it skips a document whose
   * batch has not been flushed yet. A document that cannot be published after
   * four attempts in a minute is reported once and left alone.
   */
  repair(options: RepairOptions = {}): RepairResult {
    const result: RepairResult = {
      published: [],
      unsent: [],
      stuck: [],
      deferred: 0,
    };
    if (this.destroyed || !this.sink || !this.loaded) {
      result.deferred = this.docs.size;
      return result;
    }

    const now = performance.now();
    for (const [docId, handle] of this.docs) {
      const summary = summarizeDoc(handle.doc);
      const text = this.textSummaries.get(docId) ?? createStateSummary();
      const unsent = unsentSet(summary, text);
      if (unsent.empty) {
        this.repairStates.delete(docId);
        continue;
      }
      result.unsent.push(docId);

      if (this.isFrozen() && !isControlDoc(docId)) {
        result.deferred += 1;
        continue;
      }

      if (this.pending.has(docId)) {
        result.deferred += 1;
        continue;
      }

      const state = this.repairState(docId);
      if (state.stuck) {
        result.stuck.push(docId);
        continue;
      }
      if (!options.force && now < state.nextAt) {
        result.deferred += 1;
        continue;
      }

      const delta = repairUpdate(handle.doc, text);
      if (delta.length <= EMPTY_UPDATE_BYTES) {
        // An unresolved document whose pending struct is already in the text
        // has nothing this device can publish: only the missing dependency
        // could resolve it. Count the pass so a permanent case becomes a
        // warning instead of a silent loop.
        this.noteRepairFailure(docId, state, now, "unresolved");
        if (state.stuck) result.stuck.push(docId);
        continue;
      }

      if (this.publishRepair(docId, delta)) {
        state.attempts = [];
        state.stuck = false;
        state.nextAt = now + REPAIR_BACKOFF_MS;
        this.repairCount += 1;
        result.published.push(docId);

        // A published delta clears a gap, but an unresolved document stays
        // unsent even after its pending struct is in the text: only the
        // missing dependency can clear it.
        const after = this.textSummaries.get(docId) ?? createStateSummary();
        if (unsentSet(summary, after).empty) {
          const index = result.unsent.indexOf(docId);
          if (index >= 0) result.unsent.splice(index, 1);
        }
      } else {
        this.noteRepairFailure(docId, state, now, "unconfirmed");
        if (state.stuck) result.stuck.push(docId);
      }
    }

    // A document that is still unsent may resolve on its own, or may need
    // another attempt; check again after the backoff. Stuck documents are not
    // rescheduled, so a permanent failure warns once instead of looping.
    if (
      this.sink &&
      this.loaded &&
      result.unsent.some((docId) => !result.stuck.includes(docId))
    ) {
      this.requestRepairCheck(REPAIR_BACKOFF_MS);
    }

    return result;
  }

  /**
   * Replace the append-only log with one full-state line per document.
   *
   * The snapshot is verified against the live documents before anything is
   * touched, then the caller's backup hook runs. The replacement is verified
   * too: if the sink does not hold exactly the compacted text, the previous
   * text is put back and checked. Documents are not touched, so appends
   * continue from their current state.
   */
  async compact(options: CompactionOptions = {}): Promise<CompactionOutcome> {
    const sink = this.sink;
    if (this.destroyed || !sink || !this.loaded) return "unavailable";
    if (this.locked > 0) return "locked";
    const busy = (): boolean =>
      options.fenced ? this.hasDataInFlightForFence() : this.hasInFlight();
    if (busy()) return "busy";

    const original = this.readText(sink);
    if (original === null) return "unavailable";
    // A fenced clear always runs prepareControl so an existing compact log
    // without an epoch entry still gains one; only the plain path can stop
    // here before the backup.
    if (
      !options.prepareControl &&
      buildCompactedLog(this.documents(), this.logKey).text === original
    ) {
      return "already-compact";
    }

    if (options.beforeReplace) {
      try {
        await options.beforeReplace(original);
      } catch {
        return "backup-failed";
      }
    }

    // The backup cost a disk round trip; a stroke or a remote line may have
    // arrived meanwhile. Replacing then would drop it from the shared text.
    if (this.destroyed || this.sink !== sink || !this.loaded) {
      return "unavailable";
    }
    if (busy() || this.readText(sink) !== original) return "busy";

    if (options.prepareControl) {
      const controlDoc = this.getDoc(CONTROL_DOC_ID).doc;
      controlDoc.transact(() => {
        options.prepareControl?.(
          controlDoc.getArray<unknown>(CONTROL_ARRAY_KEY),
        );
      }, "control_prepare");
    }

    // Rebuild from the documents as they are now. A remote update can arrive
    // during the backup and its line can then be removed by a resync; the
    // update is still in the documents, so the snapshot must include it.
    const docs = this.documents();
    const compacted = buildCompactedLog(docs, this.logKey);
    if (!verifyCompactedLog(compacted.records, docs)) {
      return "verification-failed";
    }
    if (compacted.text === original) return "already-compact";

    const replacement = this.replaceVerified(sink, original, compacted.text);
    if (replacement !== "replaced") return replacement;

    this.recordCompaction(compacted.records, compacted.text);
    return "compacted";
  }

  /**
   * Merge a local backup into the open log.
   *
   * Only records the current log lacks are appended, so the current text and
   * another device's newer history are kept. The appended records are applied
   * to the in-memory drawings immediately; Relay's echo is deduplicated.
   */
  async restore(
    backupText: string,
    options: RestoreOptions = {},
  ): Promise<RestoreResult> {
    const sink = this.sink;
    if (this.destroyed || !sink || !this.loaded) {
      return { outcome: "unavailable", added: 0, skipped: 0 };
    }
    if (this.locked > 0) {
      return { outcome: "locked", added: 0, skipped: 0 };
    }
    if (this.hasInFlight()) return { outcome: "busy", added: 0, skipped: 0 };

    const current = this.readText(sink);
    if (current === null) {
      return { outcome: "unavailable", added: 0, skipped: 0 };
    }
    // A backup can contain encrypted lines from a different passphrase. Do
    // not let mergeLogText silently drop them and report "already-present".
    const backupParsed = parseLog(backupText, this.logKey);
    if ((backupParsed.locked ?? 0) > 0) {
      return { outcome: "locked", added: 0, skipped: 0 };
    }
    const merged = mergeLogText(current, backupText, this.logKey);
    if (merged.added === 0) {
      return {
        outcome:
          merged.usable === 0 && merged.skipped > 0
            ? "unreadable"
            : "already-present",
        added: 0,
        skipped: merged.skipped,
      };
    }

    if (options.beforeReplace) {
      try {
        await options.beforeReplace(current);
      } catch {
        return {
          outcome: "backup-failed",
          added: 0,
          skipped: merged.skipped,
        };
      }
    }
    if (this.destroyed || this.sink !== sink || !this.loaded) {
      return { outcome: "unavailable", added: 0, skipped: merged.skipped };
    }
    if (this.hasInFlight() || this.readText(sink) !== current) {
      return { outcome: "busy", added: 0, skipped: merged.skipped };
    }

    const replacement = this.replaceVerified(sink, current, merged.text);
    if (replacement !== "replaced") {
      return { outcome: replacement, added: 0, skipped: merged.skipped };
    }

    this.ingest(merged.text, false);
    return { outcome: "restored", added: merged.added, skipped: merged.skipped };
  }

  getDoc(path: string): DocHandle {
    if (this.destroyed) {
      throw new Error("Synqra Relay transport was destroyed");
    }
    const existing = this.docs.get(path);
    if (existing) return existing;

    const doc = new Y.Doc({ gc: true });
    const text = doc.getText("content");
    const handle: DocHandle = { doc, text };

    doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === REMOTE_ORIGIN) return;
      this.queueUpdate(path, update);
    });

    this.docs.set(path, handle);
    return handle;
  }

  /**
   * Resolves once the transport view has loaded the log. The binding waits for
   * this before it seeds or reconciles a scene: without the log, the document
   * would look empty and the local scene would be broadcast as authoritative.
   */
  waitForSync(timeoutMs = 5000): Promise<void> {
    if (this.loaded) return Promise.resolve();
    if (this.destroyed) {
      return Promise.reject(new Error("Synqra Relay transport was destroyed"));
    }

    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((waiter) => waiter.timer === timer);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(
          new Error(
            "Synqra Relay transport log is not open. Run 'Synqra Relay: Open transport view'.",
          ),
        );
      }, timeoutMs);

      this.waiters.push({
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (error: Error) => {
          clearTimeout(timer);
          reject(error);
        },
        timer,
      });
    });
  }

  setSink(sink: TransportSink | null): void {
    if (this.destroyed) {
      this.sink = null;
      return;
    }
    if (this.sink === sink && sink !== null) return;

    if (!sink) {
      // Closing the view is not a lost line: there is no text to inspect, and
      // the view's onClose save is the confirmation. Pause instead of retrying
      // into the outbox, which would duplicate the line on reopen.
      if (this.repairCheckTimer !== null) {
        clearTimeout(this.repairCheckTimer);
        this.repairCheckTimer = null;
      }
      for (const entry of this.unconfirmed.values()) {
        this.clearConfirmation(entry);
      }
      this.sink = null;
      this.loaded = false;
      this.rejectWaiters(new Error("Synqra Relay transport view closed"));
      return;
    }

    this.sink = sink;
    // The new view has not loaded its file yet. Do not let a binding resolve
    // against documents from the previous view or log.
    this.loaded = false;
    // A reopened view is a fresh chance to publish. Forget the failures so a
    // document that was reported stuck can be retried; keep the notice set so
    // the same document does not warn again.
    this.repairStates.clear();
  }

  /** Only clear the sink when `sink` is still the active view. */
  clearSink(sink: TransportSink): void {
    if (this.sink !== sink) return;
    this.setSink(null);
  }

  isSink(sink: TransportSink): boolean {
    return this.sink === sink;
  }

  /**
   * Tell the transport which log file its view is loading. A different path is
   * a different log: documents, deduplication keys and queued lines from the
   * old log must not leak into it. The view calls this before it reads the new
   * file, so the reset happens before that file's records are ingested.
   */
  setSource(path: string | null): void {
    if (this.sourcePath === path) return;
    // Do not reject a binding that is waiting for this new log to load; only
    // discard the previous log's parsed state.
    this.clearParsedState();
    this.sourcePath = path;
  }

  /**
   * The view calls this after its file has loaded. Draining before the initial
   * `setViewData` would append pending lines to a buffer that Obsidian then
   * overwrites with the file's content; waiting until the load completes keeps
   * those lines.
   */
  sinkReady(sink: TransportSink): void {
    if (this.sink !== sink || this.destroyed) return;
    this.drainOutbox();
    this.resumeConfirmations();
    if (this.pending.size > 0) this.scheduleFlush();
    if (this.repairNeeded) this.requestRepairCheck();
  }

  /**
   * Apply a full or partial log. `clear` is set when Obsidian loads the view's
   * file (initial load or reload), not for incremental remote updates.
   */
  ingest(text: string, clear: boolean): void {
    if (this.destroyed) return;

    // Relay normally delivers our own append plus whatever arrived from the
    // other client. Parsing only that suffix keeps each incoming update
    // proportional to the new lines instead of the whole log, which matters
    // once a drawing session has thousands of them. A rewritten or interleaved
    // text fails the prefix test and falls back to a full parse.
    const suffix =
      !clear &&
      this.lastText.length > 0 &&
      this.lastText.endsWith("\n") &&
      text.endsWith("\n") &&
      text.length > this.lastText.length &&
      text.startsWith(this.lastText)
        ? text.slice(this.lastText.length)
        : null;
    const parsed = parseLog(suffix ?? text, this.logKey);
    const fullParse = suffix === null;
    const sawControl = parsed.records.some((record) =>
      isControlDoc(record.docId),
    );

    if (fullParse) {
      this.lineCount = parsed.records.length;
      this.skipped = parsed.skipped;
      this.locked = parsed.locked ?? 0;
      for (const record of parsed.records) {
        if (this.isCorrupt(record)) this.skipped += 1;
      }
    } else {
      // Local appends already counted their line when the sink took them.
      this.lineCount += parsed.records.length;
      this.skipped += parsed.skipped;
      this.locked += parsed.locked ?? 0;
    }
    this.lastText = text;

    // Any record that is present in the log confirms a local line, whether it
    // came back as an echo or was written by another client.
    for (const record of parsed.records) {
      const entry = this.unconfirmed.get(record.key);
      if (!entry) continue;
      this.clearConfirmation(entry);
      this.unconfirmed.delete(record.key);
    }

    // Relay's resync can replace the view text before its `tracking` flag is
    // set, dropping a just-appended line. The 1.5 s confirmation timer would
    // eventually re-append it, which looks like seconds of latency on the
    // first stroke. Only a full parse can have lost a line from the previous
    // text: a prefix-preserving suffix still contains every earlier line, so
    // skip the whole-text scan on the common path.
    if (suffix === null) this.checkUnconfirmedAgainst(text);

    // Confirm journal entries only after a record is known to apply. A
    // grammatically valid line with unusable Yjs bytes must not remove the
    // only local copy of an update.
    const confirmedKeys = new Set<string>();

    for (const [docId, records] of planReplay(parsed.records)) {
      const handle = this.getDoc(docId);
      let seen = this.seen.get(docId);
      if (!seen) {
        seen = new Set<string>();
        this.seen.set(docId, seen);
      }

      const fresh: LogRecord[] = [];
      for (const record of records) {
        if (seen.has(record.key)) {
          confirmedKeys.add(record.key);
          continue;
        }
        if (this.isCorrupt(record)) continue;
        if (seen.size >= MAX_SEEN_KEYS) seen.clear();
        seen.add(record.key);
        fresh.push(record);
      }
      if (fresh.length === 0) continue;

      // One transaction per document per ingest: the element map then emits a
      // single change event and the drawing applies one scene update, not one
      // per line in a backlog.
      handle.doc.transact(() => {
        for (const record of fresh) {
          try {
            Y.applyUpdate(handle.doc, record.update, REMOTE_ORIGIN);
            this.applied += 1;
            confirmedKeys.add(record.key);
            if (!fullParse) {
              const summary = this.summariseRecord(record.key, record.update);
              if (summary) this.addTextSummary(docId, summary);
            }
          } catch {
            // A grammatically valid line can still carry truncated or corrupt
            // Yjs bytes. Skip it, count it, and keep the rest of the log.
            // Remember the key so a later full parse counts it again.
            this.markCorrupt(record);
            this.skipped += 1;
          }
        }
      }, REMOTE_ORIGIN);
    }

    if (confirmedKeys.size > 0) {
      this.onRecordConfirmed?.([...confirmedKeys]);
    }

    if (fullParse) {
      // A full parse can lose records that a resync removed. Rebuild what the
      // text carries from the parsed records, then check whether anything the
      // documents still hold has to be published again.
      this.rebuildTextSummaries(parsed.records);
      this.requestRepairCheck();
    }

    const wasLoaded = this.loaded;
    if (clear && !this.loaded) {
      this.loaded = true;
      this.resolveWaiters();
    }

    // Only the initial load is outside Relay's `applyDataToView` save guard.
    // Draining during a remote apply would append lines while Relay has
    // `saving = true`, so its patched requestSave would silently skip the diff.
    if (clear) this.drainOutbox();

    // Once a newer epoch entry is applied, a frozen peer thaws and publishes
    // what it held back. Defer the appends out of this ingest call: Relay has
    // its save guard around remote applies.
    let thawed = false;
    if (this.frozenBaseEpoch !== null) {
      const epoch = currentEpoch(
        parseControlEntries(this.controlEntries()).entries,
      ).epoch;
      if (epoch > this.frozenBaseEpoch) {
        this.thawOnEpoch();
        thawed = true;
      }
    }
    if (clear && !wasLoaded) this.onLoaded?.();
    if (clear || sawControl || thawed) this.onProtocolChange?.();
  }

  /** Flush pending batches now; used before releasing a document or unloading. */
  flushNow(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.flush();
    this.drainOutbox();
  }

  stats(): TransportStats {
    let pendingUpdates = 0;
    for (const updates of this.pending.values()) {
      pendingUpdates += updates.length;
    }
    return {
      docs: this.dataDocumentCount(),
      pending: pendingUpdates + this.outbox.length,
      lines: this.lineCount,
      applied: this.applied,
      skipped: this.skipped,
      retries: this.retries,
      dropped: this.dropped,
      repaired: this.repairCount,
      stuckRepairs: this.stuckRepairs,
      loaded: this.loaded,
      sinkOpen: this.sink?.isOpen() ?? false,
      bytes: this.lastText.length,
      locked: this.locked,
      frozen: this.isFrozen(),
    };
  }

  private dataDocumentCount(): number {
    let count = 0;
    for (const docId of this.docs.keys()) {
      if (!isControlDoc(docId)) count += 1;
    }
    return count;
  }

  /**
   * Optional payload encryption key for lines written from now on. A loaded
   * log is parsed again so a passphrase entered after the view opened can
   * decrypt its lines without a reload.
   */
  setLogKey(key: Uint8Array | null): void {
    this.logKey = key;
    if (this.destroyed || !this.loaded || !this.sink) return;
    const text = this.readText(this.sink);
    if (text === null) return;
    this.ingest(text, true);
  }

  /** Current log text from the view, or an empty string when unavailable. */
  currentText(): string {
    if (!this.sink) return "";
    return this.readText(this.sink) ?? "";
  }

  /** True when the current text already equals a plain snapshot of the docs. */
  isCompactSnapshot(): boolean {
    if (this.destroyed || !this.sink || !this.loaded) return false;
    const original = this.readText(this.sink);
    if (original === null) return false;
    return buildCompactedLog(this.documents(), this.logKey).text === original;
  }

  /** Hold data-document appends until `untilMs` or a newer epoch entry. */
  setFrozen(untilMs: number | null, baseEpoch = 0): void {
    if (this.destroyed) return;
    if (untilMs === null) {
      if (this.frozenUntil === null && this.freezeTimer === null) return;
      this.thaw();
      return;
    }
    this.frozenUntil = Math.max(this.frozenUntil ?? 0, untilMs);
    this.frozenBaseEpoch = Math.max(this.frozenBaseEpoch ?? 0, baseEpoch);
    if (this.freezeTimer !== null) clearTimeout(this.freezeTimer);
    const delay = Math.max(0, this.frozenUntil - performance.now()) + 5;
    this.freezeTimer = setTimeout(() => {
      this.freezeTimer = null;
      if (this.frozenUntil !== null && performance.now() >= this.frozenUntil) {
        this.thaw();
      }
    }, delay);
  }

  isFrozen(): boolean {
    return this.frozenUntil !== null && performance.now() < this.frozenUntil;
  }

  /** True when a data line is queued, waiting for confirmation or unconfirmed. */
  hasDataInFlight(): boolean {
    for (const docId of this.pending.keys()) {
      if (!isControlDoc(docId)) return true;
    }
    for (const entry of this.outbox) {
      if (entry.docId === null || !isControlDoc(entry.docId)) return true;
    }
    for (const entry of this.unconfirmed.values()) {
      if (entry.docId === null || !isControlDoc(entry.docId)) return true;
    }
    return false;
  }

  /**
   * Busy test for a fenced clear: pending local edits are absorbed into the
   * snapshot, so only outbox lines and unconfirmed data lines block it.
   */
  hasDataInFlightForFence(): boolean {
    for (const entry of this.outbox) {
      if (entry.docId === null || !isControlDoc(entry.docId)) return true;
    }
    for (const entry of this.unconfirmed.values()) {
      if (entry.docId === null || !isControlDoc(entry.docId)) return true;
    }
    return false;
  }

  /** Raw values of the control document's entries, oldest first. */
  controlEntries(): unknown[] {
    return this.getDoc(CONTROL_DOC_ID)
      .doc.getArray<unknown>(CONTROL_ARRAY_KEY)
      .toArray();
  }

  /**
   * Append one validated control entry and put it in the view immediately.
   * Control writes are exempt from a freeze. Returns false only when the
   * transport is destroyed.
   */
  appendControl(entry: ControlEntry): boolean {
    if (this.destroyed) return false;
    const doc = this.getDoc(CONTROL_DOC_ID).doc;
    const log = doc.getArray<unknown>(CONTROL_ARRAY_KEY);
    doc.transact(() => {
      log.push([entry]);
    }, "control");
    this.flush();
    this.drainOutbox();
    return true;
  }

  /** True when the given record key is already applied from this log. */
  hasSeenKey(key: string): boolean {
    for (const keys of this.seen.values()) {
      if (keys.has(key)) return true;
    }
    return false;
  }

  /**
   * Re-apply journaled updates and queue them for the log again. Called once
   * after the log has loaded, so the publications land in a loaded view.
   */
  restoreQueuedUpdates(entries: readonly JournalEntry[]): number {
    if (this.destroyed) return 0;
    let applied = 0;
    for (const entry of entries) {
      if (isControlDoc(entry.docId)) continue;
      const update = decodeJournalUpdate(entry.update);
      if (!update || update.length === 0) continue;
      const handle = this.getDoc(entry.docId);
      try {
        Y.applyUpdate(handle.doc, update, "journal_restore");
        applied += 1;
      } catch {
        // A damaged journal entry must not stop the others.
      }
    }
    return applied;
  }

  /** Per-drawing record counts, sizes and history state for diagnostics. */
  documentReports(): DocumentReport[] {
    const parsed = parseLog(this.lastText, this.logKey);
    const pages = new Map<string, { records: number; bytes: number }>();
    for (const record of parsed.records) {
      if (isControlDoc(record.docId)) continue;
      const page = pages.get(record.docId) ?? { records: 0, bytes: 0 };
      page.records += 1;
      page.bytes += record.update.length + 48 + record.docId.length;
      pages.set(record.docId, page);
    }
    const ids = new Set<string>(pages.keys());
    for (const docId of this.docs.keys()) {
      if (!isControlDoc(docId)) ids.add(docId);
    }
    const reports: DocumentReport[] = [];
    for (const docId of ids) {
      const state = this.documentState(docId);
      const page = pages.get(docId) ?? { records: 0, bytes: 0 };
      reports.push({
        docId,
        records: page.records,
        bytes: page.bytes,
        unsentStructs: state?.unsent.structs.length ?? 0,
        unsentTombstones: state?.unsent.tombstones.length ?? 0,
        unresolved: state?.summary.unresolved ?? false,
        stuck: this.repairStates.get(docId)?.stuck ?? false,
      });
    }
    reports.sort((left, right) => left.docId.localeCompare(right.docId));
    return reports;
  }

  /**
   * Clear the current log's parsed state while keeping the same sink and the
   * same instance. Used when the user switches the transport log path: the
   * view is reloaded with the new file, so old documents must not leak into it.
   */
  reset(): void {
    if (this.destroyed) return;
    this.rejectWaiters(new Error("Synqra Relay transport was reset"));
    this.clearParsedState();
    this.sourcePath = null;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.rejectWaiters(new Error("Synqra Relay transport was destroyed"));
    this.clearParsedState();
    this.sink = null;
    this.sourcePath = null;
  }

  private queueUpdate(path: string, update: Uint8Array): void {
    if (this.destroyed || update.length === 0) return;
    const updates = this.pending.get(path);
    if (updates) {
      updates.push(update);
    } else {
      this.pending.set(path, [update]);
    }
    if (!isControlDoc(path)) {
      this.onLocalQueued?.(path, encodeUpdate(update), update);
    }
    if (this.sink) this.scheduleFlush();
  }

  private hasInFlight(): boolean {
    return (
      this.pending.size > 0 ||
      this.outbox.length > 0 ||
      this.unconfirmed.size > 0
    );
  }

  /** Read the sink defensively: a view can be unreadable while it saves. */
  private readText(sink: TransportSink): string | null {
    try {
      return sink.text();
    } catch {
      return null;
    }
  }

  /**
   * Replace the whole text and prove the result. A sink can write and then
   * throw, so success is decided by the text, never by the return value.
   */
  private replaceVerified(
    sink: TransportSink,
    original: string,
    next: string,
  ): ReplacementOutcome {
    try {
      sink.replace(next);
    } catch {
      // Inspect the text below: the view may have written before throwing.
    }
    const text = this.readText(sink);
    if (text === next) return "replaced";
    if (text === original) return "unavailable";
    return this.rollback(sink, original) ? "rolled-back" : "rollback-failed";
  }

  /** Put the pre-replacement text back and prove the sink holds it. */
  private rollback(sink: TransportSink, original: string): boolean {
    try {
      sink.replace(original);
    } catch {
      // The text check below is the actual verification.
    }
    try {
      return sink.text() === original;
    } catch {
      return false;
    }
  }

  private dropInFlight(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.clearUnconfirmed();
    this.pending.clear();
    this.outbox.length = 0;
  }

  private recordCompaction(
    records: readonly LogRecord[],
    text: string,
  ): void {
    this.lastText = text;
    this.lineCount = records.length;
    this.skipped = 0;
    this.locked = 0;
    this.corrupt.clear();
    this.textSummaries.clear();
    this.repairStates.clear();
    this.repairNeeded = false;
    // The snapshot carries the full state of every document, including
    // pending local edits, so queued and unconfirmed lines are now redundant.
    this.dropInFlight();

    // The snapshot lines are our own state. Mark them seen so Relay's echo
    // does not count them as remote updates applied from the log, and rebuild
    // `T` from the snapshot: the first post-clear unsent check must be empty.
    this.seen.clear();
    for (const record of records) {
      let seen = this.seen.get(record.docId);
      if (!seen) {
        seen = new Set<string>();
        this.seen.set(record.docId, seen);
      }
      seen.add(record.key);
      const summary = this.summariseRecord(record.key, record.update);
      if (summary) this.addTextSummary(record.docId, summary);
    }
    this.onCompacted?.();
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null || this.destroyed) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
      this.drainOutbox();
    }, this.batchMs);
  }

  private flush(): void {
    if (this.destroyed) return;
    const frozen = this.isFrozen();

    for (const [path, updates] of [...this.pending]) {
      if (frozen && !isControlDoc(path)) continue;
      this.pending.delete(path);
      if (updates.length === 0) continue;

      let merged: Uint8Array;
      try {
        merged = Y.mergeUpdates(updates);
      } catch {
        for (const update of updates) this.appendUpdate(path, update);
        continue;
      }
      this.appendUpdate(path, merged);
    }
  }

  private appendUpdate(path: string, update: Uint8Array): void {
    const key = encodeUpdate(update);
    const summary = this.summariseRecord(key, update);
    this.markSeen(path, key);
    const line = encodeLine(path, update, this.logKey);
    if (this.append(line, key, path)) {
      this.trackLocalLine(key, line, path);
      if (summary) this.addTextSummary(path, summary);
    }
  }

  private markSeen(path: string, key: string): void {
    let seen = this.seen.get(path);
    if (!seen) {
      seen = new Set<string>();
      this.seen.set(path, seen);
    }
    if (seen.size >= MAX_SEEN_KEYS) seen.clear();
    seen.add(key);
  }

  /** Returns true when the sink accepted the line immediately. */
  private append(
    line: string,
    key: string | null,
    docId: string | null = null,
  ): boolean {
    if (this.sink) {
      try {
        this.sink.append(line);
        this.noteLocalAppend();
        return true;
      } catch {
        // The view could not take the line; keep it for the next drain.
      }
    }
    this.outbox.push({ line, key, docId });
    return false;
  }

  /**
   * Count a line the view now holds and remember the resulting text. The text
   * becomes the base for the next suffix parse; otherwise the next ingest of
   * this line would count it a second time.
   */
  private noteLocalAppend(): void {
    this.lineCount += 1;
    if (this.sink) this.lastText = this.sink.text();
  }

  private summariseRecord(
    key: string,
    update: Uint8Array,
  ): StateSummary | null {
    const cached = this.recordSummaries.get(key);
    if (cached !== undefined) return cached;

    let summary: StateSummary | null = null;
    try {
      summary = summarizeUpdate(update);
    } catch {
      // A corrupt record is already counted by ingest; it contributes nothing.
      summary = null;
    }
    if (this.recordSummaries.size >= MAX_SEEN_KEYS) {
      this.recordSummaries.clear();
    }
    this.recordSummaries.set(key, summary);
    return summary;
  }

  private addTextSummary(docId: string, summary: StateSummary): void {
    let text = this.textSummaries.get(docId);
    if (!text) {
      text = createStateSummary();
      this.textSummaries.set(docId, text);
    }
    mergeStateSummary(text, summary);
  }

  private rebuildTextSummaries(records: readonly LogRecord[]): void {
    this.textSummaries.clear();
    for (const record of records) {
      if (this.isCorrupt(record)) continue;
      const summary = this.summariseRecord(record.key, record.update);
      if (summary) this.addTextSummary(record.docId, summary);
    }
  }

  private refreshTextSummaries(): void {
    const sink = this.sink;
    const text = sink ? this.readText(sink) : null;
    if (text === null) return;
    const parsed = parseLog(text, this.logKey);
    this.lineCount = parsed.records.length;
    this.locked = parsed.locked ?? 0;
    this.rebuildTextSummaries(parsed.records);
  }

  private repairState(docId: string): RepairState {
    const existing = this.repairStates.get(docId);
    if (existing) return existing;
    const state: RepairState = { nextAt: 0, attempts: [], stuck: false };
    this.repairStates.set(docId, state);
    return state;
  }

  private noteRepairFailure(
    docId: string,
    state: RepairState,
    now: number,
    reason: RepairFailure,
  ): void {
    state.attempts.push(now);
    state.attempts = state.attempts.filter(
      (at) => now - at < REPAIR_ATTEMPT_WINDOW_MS,
    );
    state.nextAt = now + REPAIR_BACKOFF_MS;
    if (state.attempts.length <= REPAIR_MAX_ATTEMPTS || state.stuck) return;

    state.stuck = true;
    this.stuckRepairs += 1;
    if (this.warnedRepair.has(docId)) return;
    this.warnedRepair.add(docId);
    this.onRepairStuck?.(docId, reason);
  }

  private publishRepair(docId: string, update: Uint8Array): boolean {
    const key = encodeUpdate(update);
    const summary = this.summariseRecord(key, update);
    const line = encodeLine(docId, update, this.logKey);
    this.markSeen(docId, key);
    if (!this.append(line, key, docId)) return false;
    this.trackLocalLine(key, line, docId);

    const text = this.sink ? this.readText(this.sink) : null;
    if (text === null || !text.includes(line)) {
      // The view accepted the call but does not hold the line. `append`
      // already counted it, so correct the count to what the text really
      // holds, rebuild `T`, and let the repair budget decide when to stop.
      if (text !== null) {
        const parsed = parseLog(text, this.logKey);
        this.lineCount = parsed.records.length;
        this.rebuildTextSummaries(parsed.records);
      }
      return false;
    }

    if (summary) this.addTextSummary(docId, summary);
    return true;
  }

  private requestRepairCheck(delayMs = this.repairQuietMs): void {
    if (this.destroyed) return;
    this.repairNeeded = true;
    if (this.repairCheckTimer !== null) return;
    this.repairCheckTimer = setTimeout(() => {
      this.repairCheckTimer = null;
      if (!this.repairNeeded || this.destroyed) return;
      this.repairNeeded = false;
      this.repair();
    }, Math.max(0, delayMs));
  }

  private drainOutbox(): void {
    const sink = this.sink;
    if (!sink) return;
    const frozen = this.isFrozen();
    const remaining: OutboxLine[] = [];
    let blocked = false;

    for (const entry of this.outbox) {
      const allowed = !(
        frozen && !(entry.docId !== null && isControlDoc(entry.docId))
      );
      if (blocked || !allowed) {
        remaining.push(entry);
        continue;
      }
      try {
        sink.append(entry.line);
        this.noteLocalAppend();
        if (entry.key) {
          this.trackLocalLine(entry.key, entry.line, entry.docId);
          if (entry.docId) {
            const summary = this.recordSummaries.get(entry.key);
            if (summary) this.addTextSummary(entry.docId, summary);
          }
        }
      } catch {
        blocked = true;
        remaining.push(entry);
      }
    }
    this.outbox.length = 0;
    this.outbox.push(...remaining);
  }

  /**
   * Relay's `requestSave` falls back to `resync()` while its `tracking` flag is
   * false. A line appended in that window is written to the view and then
   * overwritten by the resync, without ever reaching Relay's document. Keep
   * sent lines under observation for a short time and re-append one that
   * disappears. Yjs updates are idempotent, so a duplicate is harmless.
   */
  private trackLocalLine(
    key: string,
    line: string,
    docId: string | null,
  ): void {
    if (this.destroyed || this.unconfirmed.has(key)) return;
    const entry: UnconfirmedLine = {
      line,
      docId,
      attempts: 0,
      checks: 0,
      fastRetried: false,
      timer: null,
    };
    this.unconfirmed.set(key, entry);
    this.scheduleConfirmation(key, entry);
  }

  private checkUnconfirmedAgainst(text: string): void {
    if (this.unconfirmed.size === 0) return;
    let missing = false;
    for (const [key, entry] of this.unconfirmed) {
      if (text.includes(entry.line)) {
        this.clearConfirmation(entry);
        this.unconfirmed.delete(key);
      } else {
        missing = true;
      }
    }
    if (missing) this.scheduleLostLineCheck();
  }

  private scheduleLostLineCheck(): void {
    if (this.lostLineTimer !== null || this.destroyed) return;
    this.lostLineTimer = setTimeout(() => {
      this.lostLineTimer = null;
      if (this.destroyed || !this.sink) return;

      const text = this.sink.text();
      for (const [key, entry] of [...this.unconfirmed]) {
        if (text.includes(entry.line)) {
          this.clearConfirmation(entry);
          this.unconfirmed.delete(key);
          continue;
        }
        // One immediate attempt catches a resync that finished after its
        // setViewData. If that did not survive either, leave the line to the
        // periodic confirmation timer instead of burning every retry at once.
        if (!entry.fastRetried) {
          entry.fastRetried = true;
          this.retryMissingLine(key, entry);
        }
      }
    }, LOST_LINE_RETRY_MS);
  }

  private retryMissingLine(key: string, entry: UnconfirmedLine): void {
    if (this.destroyed || this.unconfirmed.get(key) !== entry) return;
    if (
      this.isFrozen() &&
      !(entry.docId !== null && isControlDoc(entry.docId))
    ) {
      // Hold the retry until the thaw; a freeze must not burn attempts.
      this.scheduleConfirmation(key, entry);
      return;
    }
    if (entry.attempts >= MAX_RETRIES) {
      this.dropped += 1;
      this.clearConfirmation(entry);
      this.unconfirmed.delete(key);
      // The line is gone from the view; learn what the text really carries and
      // let the repair pass publish the update from the document instead.
      this.refreshTextSummaries();
      this.requestRepairCheck();
      return;
    }

    entry.attempts += 1;
    this.resend(entry.line, entry.docId);
    this.scheduleConfirmation(key, entry);
  }

  private scheduleConfirmation(key: string, entry: UnconfirmedLine): void {
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      this.confirmLocalLine(key, entry);
    }, this.retryMs);
  }

  private confirmLocalLine(key: string, entry: UnconfirmedLine): void {
    if (this.destroyed || this.unconfirmed.get(key) !== entry) return;

    const sink = this.sink;
    if (!sink) {
      // Paused while the view is closed; sinkReady resumes after the file load.
      entry.timer = null;
      return;
    }

    const text = sink.text();
    if (text.includes(entry.line)) {
      entry.checks += 1;
      if (entry.checks >= 2) {
        this.unconfirmed.delete(key);
        return;
      }
      this.scheduleConfirmation(key, entry);
      return;
    }

    this.retryMissingLine(key, entry);
  }

  private resend(line: string, docId: string | null): void {
    if (this.destroyed) return;
    this.retries += 1;
    if (this.sink) {
      try {
        this.sink.append(line);
        this.noteLocalAppend();
        return;
      } catch {
        // Fall through to the outbox.
      }
    }
    this.outbox.push({ line, key: null, docId });
  }

  private resumeConfirmations(): void {
    for (const [key, entry] of this.unconfirmed) {
      if (entry.timer === null) this.scheduleConfirmation(key, entry);
    }
  }

  private isCorrupt(record: { docId: string; key: string }): boolean {
    return this.corrupt.get(record.docId)?.has(record.key) ?? false;
  }

  private markCorrupt(record: { docId: string; key: string }): void {
    let keys = this.corrupt.get(record.docId);
    if (!keys) {
      keys = new Set<string>();
      this.corrupt.set(record.docId, keys);
    }
    if (keys.size >= MAX_SEEN_KEYS) keys.clear();
    keys.add(record.key);
  }

  private clearConfirmation(entry: UnconfirmedLine): void {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  private clearUnconfirmed(): void {
    for (const entry of this.unconfirmed.values()) {
      this.clearConfirmation(entry);
    }
    this.unconfirmed.clear();
  }

  private clearFreeze(): void {
    if (this.freezeTimer !== null) {
      clearTimeout(this.freezeTimer);
      this.freezeTimer = null;
    }
    this.frozenUntil = null;
    this.frozenBaseEpoch = null;
  }

  /** End a freeze and publish everything that was held back. */
  private thaw(): void {
    this.clearFreeze();
    this.flush();
    this.drainOutbox();
    this.resumeConfirmations();
    if (this.pending.size > 0 || this.outbox.length > 0) {
      this.scheduleFlush();
    }
    this.requestRepairCheck(0);
  }

  /** End a freeze when a newer epoch arrived; appends wait for the timer. */
  private thawOnEpoch(): void {
    this.clearFreeze();
    if (this.pending.size > 0 || this.outbox.length > 0) {
      this.scheduleFlush();
    }
    this.resumeConfirmations();
    this.requestRepairCheck();
  }

  private clearParsedState(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.lostLineTimer !== null) {
      clearTimeout(this.lostLineTimer);
      this.lostLineTimer = null;
    }
    if (this.repairCheckTimer !== null) {
      clearTimeout(this.repairCheckTimer);
      this.repairCheckTimer = null;
    }
    this.clearFreeze();
    this.locked = 0;
    this.clearUnconfirmed();
    this.clearDocuments();
    this.textSummaries.clear();
    this.recordSummaries.clear();
    this.repairStates.clear();
    this.warnedRepair.clear();
    this.repairNeeded = false;
    this.lastText = "";
    this.lineCount = 0;
    this.applied = 0;
    this.skipped = 0;
    this.retries = 0;
    this.dropped = 0;
    this.repairCount = 0;
    this.stuckRepairs = 0;
    this.loaded = false;
  }

  private clearDocuments(): void {
    for (const handle of this.docs.values()) handle.doc.destroy();
    this.docs.clear();
    this.pending.clear();
    this.seen.clear();
    this.corrupt.clear();
    this.outbox.length = 0;
  }

  private resolveWaiters(): void {
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
  }

  private rejectWaiters(error: Error): void {
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }
}
