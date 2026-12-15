import { describe, expect, test } from "bun:test";
import { diagnosticsText } from "../src/status/Diagnostics";
import { statusText, statusTooltip } from "../src/status/Status";

const base = {
  relayAvailable: true,
  registrationRequested: true,
  viewOpen: true,
  loaded: true,
  docs: 2,
  skipped: 0,
  dropped: 0,
};

describe("statusText", () => {
  test("reports a missing Relay", () => {
    expect(statusText({ ...base, relayAvailable: false })).toBe(
      "Synqra Relay: Relay not found",
    );
  });

  test("reports missing registration", () => {
    expect(statusText({ ...base, registrationRequested: false })).toBe(
      "Synqra Relay: Relay registration missing",
    );
  });

  test("reports a closed transport", () => {
    expect(statusText({ ...base, viewOpen: false })).toBe(
      "Synqra Relay: transport closed",
    );
  });

  test("reports a loading log", () => {
    expect(statusText({ ...base, loaded: false })).toBe(
      "Synqra Relay: loading log",
    );
  });

  test("reports unreadable lines", () => {
    expect(statusText({ ...base, skipped: 3 })).toBe(
      "Synqra Relay: log open, 3 unreadable lines",
    );
  });

  test("reports dropped local lines", () => {
    expect(statusText({ ...base, dropped: 2 })).toBe(
      "Synqra Relay: log open, 2 dropped lines",
    );
  });

  test("pluralizes drawings", () => {
    expect(statusText(base)).toBe("Synqra Relay: log open, 2 drawings");
    expect(statusText({ ...base, docs: 1 })).toBe(
      "Synqra Relay: log open, 1 drawing",
    );
  });
});

describe("statusTooltip", () => {
  test("states registration, attachment uncertainty and the click target", () => {
    const tooltip = statusTooltip(base);
    expect(tooltip).toContain("Registration: requested");
    expect(tooltip).toContain("does not confirm");
    expect(tooltip).toContain("Click for diagnostics.");
  });
});

describe("diagnosticsText", () => {
  test("names the API, transport and runtime gap", () => {
    const text = diagnosticsText({
      version: "0.1.0",
      relayAvailable: true,
      relayReason: null,
      relayUser: "A",
      registrationRequested: true,
      viewOpen: true,
      loaded: true,
      logPath: "synqra-relay-log.md",
      lines: 10,
      docs: 2,
      applied: 8,
      skipped: 0,
      retries: 0,
      dropped: 0,
      repaired: 2,
      stuckRepairs: 1,
      unsentDocuments: 0,
      unsentTombstones: 0,
      unsentUnresolved: 0,
      pending: 0,
      clearLogWhenIdle: true,
      backupCount: 2,
      backupUnreadable: 1,
      backupLatest: "2026-12-07 12:03:04 (before a clear, 4 records)",
      backupFolder: ".obsidian/plugins/synqra-relay/backups",
    });
    expect(text).toContain("API: available");
    expect(text).toContain("not verified by this panel");
    expect(text).toContain("Auto-clear: on (enabled in settings)");
    expect(text).toContain("Backups: 2 local for this log, 1 unreadable");
    expect(text).toContain("Repaired lines: 2");
    expect(text).toContain(
      "Unsent history: 0 documents, 0 tombstone ranges, 0 unresolved",
    );
    expect(text).toContain("Stuck repairs: 1");
    expect(text).toContain("Latest backup: 2026-12-07 12:03:04");
    expect(text).toContain("before a clear");
  });

  test("reports log size, encryption, documents and protocol state", () => {
    const text = diagnosticsText({
      version: "0.2.0",
      relayAvailable: true,
      relayReason: null,
      relayUser: "A",
      registrationRequested: true,
      viewOpen: true,
      loaded: true,
      logPath: "Shared/synqra-relay-log.md",
      lines: 2500,
      docs: 1,
      applied: 40,
      skipped: 0,
      retries: 1,
      dropped: 0,
      pending: 0,
      clearLogWhenIdle: false,
      backupCount: 1,
      backupLatest: null,
      backupFolder: ".obsidian/plugins/synqra-relay/backups",
      relayVersion: "0.8.12",
      obsidianVersion: "1.8.7",
      logBytes: 1_500_000,
      logLevel: "large",
      encryptionEnabled: true,
      lockedLines: 2,
      documents: [
        {
          docId: "Board.excalidraw.md",
          records: 4,
          bytes: 2048,
          unsentStructs: 1,
          unsentTombstones: 0,
          unresolved: false,
          stuck: true,
        },
      ],
      protocol: {
        enabled: true,
        epoch: 1,
        parentEpoch: 0,
        seenEpoch: 1,
        roster: ["dev-a", "dev-b"],
        selfId: "dev-a",
        acknowledged: 1,
        expected: 1,
        clearing: null,
        ignored: 3,
        rollback: false,
      },
    });
    expect(text).toContain("Obsidian: 1.8.7");
    expect(text).toContain("Version: 0.8.12");
    expect(text).toContain("Log size: 1.50 MB (large)");
    expect(text).toContain("Encryption: on (new lines encrypted)");
    expect(text).toContain("Locked encrypted lines: 2");
    expect(text).toContain("Multi-device clearing");
    expect(text).toContain("Protocol: on");
    expect(text).toContain("Epoch: 1 (parent 0; this device has seen 1)");
    expect(text).toContain("Devices: 2 known (this: dev-a)");
    expect(text).toContain("last proposal: 1 of 1 acknowledged");
    expect(text).toContain("Clearing: idle");
    expect(text).toContain("Ignored control entries: 3");
    expect(text).toContain("Rollback detected: no");
    expect(text).toContain("Drawings in this log");
    expect(text).toContain("Board.excalidraw.md: 4 record(s)");
    expect(text).toContain("unsent structs 1");
    expect(text).toContain("unresolved no, stuck yes");
  });

  test("reports an unavailable API", () => {
    const text = diagnosticsText({
      version: "0.1.0",
      relayAvailable: false,
      relayReason: "not installed",
      relayUser: null,
      registrationRequested: false,
      viewOpen: false,
      loaded: false,
      logPath: "synqra-relay-log.md",
      lines: 0,
      docs: 0,
      applied: 0,
      skipped: 0,
      retries: 0,
      dropped: 0,
      pending: 0,
      clearLogWhenIdle: false,
      backupCount: 0,
      backupLatest: null,
      backupFolder: ".obsidian/plugins/synqra-relay/backups",
    });
    expect(text).toContain("not installed");
    expect(text).toContain("Auto-clear: off (multi-device safe default)");
    expect(text).toContain("Backups: 0 local for this log");
    expect(text).toContain("Latest backup: none");
    expect(text).toContain(
      "Unsent history: unknown (transport log not loaded)",
    );
  });
});
