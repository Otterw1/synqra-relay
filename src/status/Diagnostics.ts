/** Per-drawing line in the diagnostics report. */
export interface DocumentDiagnostic {
  docId: string;
  records: number;
  bytes: number;
  unsentStructs: number;
  unsentTombstones: number;
  unresolved: boolean;
  stuck: boolean;
}

/** Multi-device clearing state shown in diagnostics. */
export interface ProtocolDiagnostic {
  enabled: boolean;
  epoch: number;
  parentEpoch: number | null;
  seenEpoch: number;
  roster: string[];
  selfId: string | null;
  acknowledged: number;
  expected: number;
  /** "idle", "proposed at 12:04:11, 1 of 2 acknowledged", "clearing"... */
  clearing: string | null;
  ignored: number;
  rollback: boolean;
}

export interface DiagnosticsInput {
  version: string;
  relayAvailable: boolean;
  relayReason: string | null;
  relayUser: string | null;
  registrationRequested: boolean;
  viewOpen: boolean;
  loaded: boolean;
  logPath: string;
  lines: number;
  docs: number;
  applied: number;
  skipped: number;
  retries: number;
  dropped: number;
  /** Local lines published by the repair pass this session. */
  repaired?: number;
  /** Documents whose repair budget was exhausted. */
  stuckRepairs?: number;
  /** Documents the log does not fully carry. */
  unsentDocuments?: number;
  unsentTombstones?: number;
  unsentUnresolved?: number;
  pending: number;
  clearLogWhenIdle: boolean;
  backupCount: number;
  /** Backup files for this log that exist but could not be read. */
  backupUnreadable?: number;
  /** `createdAt`, reason and record count of the newest local backup. */
  backupLatest: string | null;
  backupFolder: string;
  /** Runtime versions, when the caller can read them. */
  relayVersion?: string | null;
  obsidianVersion?: string | null;
  /** Approximate log size and its warning level. */
  logBytes?: number;
  logLevel?: string;
  /** Whether new lines are encrypted with a passphrase. */
  encryptionEnabled?: boolean;
  /** Encrypted lines this session's key could not read. */
  lockedLines?: number;
  /** One entry per drawing in memory or in the log. */
  documents?: readonly DocumentDiagnostic[];
  /** Fenced clear protocol state. */
  protocol?: ProtocolDiagnostic;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1_000_000) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1_000_000).toFixed(2)} MB`;
}

function yesNo(value: boolean): string {
  return value ? "yes" : "no";
}

function shortId(id: string): string {
  return id.length <= 8 ? id : id.slice(0, 8);
}

export function diagnosticsText(input: DiagnosticsInput): string {
  const unsent =
    input.unsentDocuments === undefined
      ? "  Unsent history: unknown (transport log not loaded)"
      : `  Unsent history: ${input.unsentDocuments} documents, ${
          input.unsentTombstones ?? 0
        } tombstone ranges, ${input.unsentUnresolved ?? 0} unresolved`;

  const lines: string[] = [
    `Synqra Relay ${input.version} (fork of Synqra 0.1.7)`,
  ];
  if (input.obsidianVersion !== undefined) {
    lines.push(`Obsidian: ${input.obsidianVersion ?? "unknown"}`);
  }
  lines.push(
    "",
    "Relay",
    `  API: ${input.relayAvailable ? "available" : "not available"}`,
    `  Detail: ${input.relayReason ?? "registerTextView and unregisterTextView are callable"}`,
    `  User: ${input.relayUser ?? "not exposed"}`,
  );
  if (input.relayVersion !== undefined) {
    lines.push(`  Version: ${input.relayVersion ?? "unknown"}`);
  }
  lines.push(
    `  Text-view registration: ${
      input.registrationRequested
        ? "requested (Relay does not confirm attachment)"
        : "not requested"
    }`,
    "",
    "Transport",
    `  View: ${input.viewOpen ? "open" : "closed"}`,
    `  Log loaded: ${input.loaded ? "yes" : "no"}`,
    `  Log file: ${input.logPath}`,
    `  Data lines: ${input.lines}`,
    `  Pending batches: ${input.pending}`,
    `  Applied updates: ${input.applied}`,
    `  Unreadable lines: ${input.skipped}`,
    `  Retried lines: ${input.retries}`,
    `  Dropped lines: ${input.dropped}`,
    `  Repaired lines: ${input.repaired ?? 0}`,
    unsent,
    `  Stuck repairs: ${input.stuckRepairs ?? 0}`,
    `  Drawings in log: ${input.docs}`,
  );

  if (input.logBytes !== undefined) {
    lines.push(
      `  Log size: ${formatBytes(input.logBytes)}${
        input.logLevel ? ` (${input.logLevel})` : ""
      }`,
    );
  }
  if (input.encryptionEnabled !== undefined) {
    lines.push(
      `  Encryption: ${input.encryptionEnabled ? "on (new lines encrypted)" : "off"}`,
    );
  }
  if ((input.lockedLines ?? 0) > 0) {
    lines.push(
      `  Locked encrypted lines: ${input.lockedLines} (set the same passphrase or restore a backup)`,
    );
  }

  lines.push(
    `  Auto-clear: ${
      input.clearLogWhenIdle
        ? "on (enabled in settings)"
        : "off (multi-device safe default)"
    }`,
    `  Backups: ${input.backupCount} local for this log${
      (input.backupUnreadable ?? 0) > 0
        ? `, ${input.backupUnreadable} unreadable`
        : ""
    }`,
    `  Latest backup: ${input.backupLatest ?? "none"}`,
    `  Backup folder: ${input.backupFolder}`,
  );

  if (input.protocol) {
    const p = input.protocol;
    lines.push(
      "",
      "Multi-device clearing",
      `  Protocol: ${p.enabled ? "on" : "paused"}`,
      `  Epoch: ${p.epoch}${
        p.parentEpoch !== null
          ? ` (parent ${p.parentEpoch}; this device has seen ${p.seenEpoch})`
          : ` (no epoch entry yet; this device has seen ${p.seenEpoch})`
      }`,
      `  Devices: ${p.roster.length} known${
        p.selfId ? ` (this: ${shortId(p.selfId)})` : ""
      }; last proposal: ${p.acknowledged} of ${p.expected} acknowledged`,
      `  Clearing: ${p.clearing ?? "idle"}`,
      `  Ignored control entries: ${p.ignored}`,
      `  Rollback detected: ${
        p.rollback
          ? "yes (automatic clear blocked; a manual clear asks first)"
          : "no"
      }`,
    );
  }

  if (input.documents !== undefined) {
    lines.push("", "Drawings in this log");
    if (input.documents.length === 0) {
      lines.push("  none");
    } else {
      const shown = input.documents.slice(0, 20);
      for (const doc of shown) {
        lines.push(
          `  ${doc.docId}: ${doc.records} record(s), ~${formatBytes(doc.bytes)}, unsent structs ${doc.unsentStructs}, tombstones ${doc.unsentTombstones}, unresolved ${yesNo(doc.unresolved)}, stuck ${yesNo(doc.stuck)}`,
        );
      }
      if (input.documents.length > shown.length) {
        lines.push(`  ... and ${input.documents.length - shown.length} more`);
      }
    }
  }

  lines.push(
    "",
    "Mode",
    "  Excalidraw elements travel as Yjs updates inside one Relay-synced Markdown text view.",
    "  No WebSocket, no Synqra server, no room, no password, no Relay document access.",
    "  The log file must be inside a folder Relay shares; Relay's API cannot verify that.",
    "  Notes are left to Relay's own text views; this fork does not bind Markdown editors.",
    "  Live cursors are not available: Relay's public API has no awareness channel.",
    "  Live two-client test: not verified by this panel (see README checklist).",
  );
  return lines.join("\n");
}
