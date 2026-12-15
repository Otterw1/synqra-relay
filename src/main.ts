import {
  apiVersion,
  normalizePath,
  Notice,
  Plugin,
  TFile,
  type WorkspaceLeaf,
} from "obsidian";
import { ExcalidrawBinding } from "./excalidraw/ExcalidrawBinding";
import { countExcalidrawViews } from "./excalidraw/ExcalidrawApi";
import {
  inspectRelay,
  relayPluginVersion,
  requestTextViewRegistration,
  requestTextViewRemoval,
  resolveRelayApi,
  type RelayApiV0,
} from "./relay/RelayApi";
import {
  IdleLogClear,
  type LogClearOutcome,
} from "./relay/IdleLogClear";
import {
  BACKUP_LIMIT,
  backupLogHash,
  backupReasonLabel,
  CompactionBackups,
  parseBackupName,
  type BackupEntry,
} from "./relay/CompactionBackup";
import type { StateSummary } from "./relay/CompactionProtocol";
import { deriveLogKey } from "./relay/LogCrypto";
import { logSizeStatus, type LogSizeLevel } from "./relay/LogBenchmark";
import { ensureTransportLog } from "./relay/LogProvisioning";
import { acknowledgeProposals } from "./relay/FencedPeer";
import {
  DEFAULT_SETTLE_MS,
  acksFor,
  ackUsable,
  currentEpoch,
  deviceStatuses,
  parseControlEntries,
  rosterFromEntries,
  shortDeviceId,
  type AckEntry,
  type DeviceStatus,
  type ProposalEntry,
} from "./relay/ProtocolControl";
import { runFencedClear, type FencedProgress } from "./relay/FencedClear";
import { isControlDoc } from "./relay/RelayLogCodec";
import {
  RelayLogView,
  RELAY_TRANSPORT_VIEW_TYPE,
} from "./relay/RelayLogView";
import {
  RelayTransport,
  type CompactionOutcome,
  type RestoreResult,
} from "./relay/RelayTransport";
import {
  checkRelaySetup,
  setupCheckText,
  sharedFoldersFromRelayData,
} from "./relay/RelaySetupCheck";
import {
  addJournalEntries,
  encodeJournalUpdate,
  FileJournalStorage,
  parseJournal,
  removeJournalKeys,
  serializeJournal,
  type JournalEntry,
} from "./relay/UnsentJournal";
import { AdapterBackupStorage, backupDirectory } from "./relay/VaultBackups";
import {
  autoClearWasEnabled,
  DEFAULT_SETTINGS,
  needsAutoClearMigration,
  normalizeSettings,
  randomId,
  type Settings,
} from "./settings/Settings";
import { SettingsTab } from "./settings/SettingsTab";
import {
  diagnosticsText,
  type ProtocolDiagnostic,
} from "./status/Diagnostics";
import { statusText, statusTooltip } from "./status/Status";
import { BackupRestoreModal } from "./ui/BackupRestoreModal";
import { ConfirmModal } from "./ui/ConfirmModal";
import { DiagnosticsModal } from "./ui/DiagnosticsModal";
import { Logger } from "./utils/Logger";

const PLUGIN_ID = "synqra-relay";
const STATUS_REFRESH_MS = 2000;
/**
 * Give a pane switch a moment to settle before compacting. Opening another
 * drawing within this window cancels the clear when the timer fires.
 */
const IDLE_CLEAR_DELAY_MS = 3000;
/** How often the peer side checks for new clear proposals and answers them. */
const PROTOCOL_TICK_MS = 250;

/** Shared restore-notice suffix; a clean backup says nothing extra. */
function skippedLines(count: number): string {
  return count > 0 ? ` ${count} unreadable backup line(s) were skipped.` : "";
}

export type LogPathSwitchResult = "switched" | "no-view" | "failed";

export default class SynqraRelayPlugin extends Plugin {
  override settings: Settings = DEFAULT_SETTINGS;

  private transport!: RelayTransport;
  private backups!: CompactionBackups;
  private binding: ExcalidrawBinding | null = null;
  private logger!: Logger;
  private statusBar: HTMLElement | null = null;
  private registeredApi: RelayApiV0 | null = null;
  private relayRegistrationRequested = false;
  private started = false;
  private idleClear!: IdleLogClear;
  private clearingLog = false;
  private restoringLog = false;
  /** Only one background failure notice per session is useful. */
  private autoClearFailureNoticed = false;
  private sawDrawing = false;
  private pathChangeQueue: Promise<unknown> = Promise.resolve();
  private logKey: Uint8Array | null = null;
  private readonly sessionId = randomId(8);
  private readonly helloWritten = new Set<string>();
  private readonly protocolAnswered = new Set<string>();
  private readonly protocolFirstSeen = new Map<string, number>();
  private readonly rollbackNoticed = new Set<string>();
  private protocolTicking = false;
  private warnedLogSize: LogSizeLevel = "ok";
  private lastProgress: FencedProgress | null = null;
  private progressWallStart: number | null = null;
  private journalEntries: JournalEntry[] = [];
  private journalPathKey: string | null = null;
  private journalSaveTimer: number | null = null;
  private journalWrite: Promise<void> = Promise.resolve();
  private journalWarned = false;

  override async onload(): Promise<void> {
    this.logger = new Logger();
    const raw: unknown = await this.loadData();
    this.settings = normalizeSettings(raw);
    if (needsAutoClearMigration(raw)) {
      // The old default enabled a background rewrite that can replace another
      // device's unsent edits. Disable it once instead of inheriting it, and
      // persist the new version so the next choice is the user's.
      const hadAutoClear = autoClearWasEnabled(raw);
      try {
        await this.saveData(this.settings);
      } catch (error) {
        this.logger.error("saving the migrated settings failed", error);
      }
      if (hadAutoClear) {
        new Notice(
          "Synqra Relay: automatic log clearing is now off by default, because a clear can replace another device's unsent edits. Enable it in settings only when this is the only active device; every clear is backed up locally first.",
          12000,
        );
      }
    }
    if (this.settings.deviceId.length === 0) {
      this.settings.deviceId = randomId(12);
      try {
        await this.saveData(this.settings);
      } catch (error) {
        this.logger.error("saving the device id failed", error);
      }
    }
    this.transport = new RelayTransport();
    this.applyLogKey();
    this.transport.onLoaded = () => {
      void this.loadJournalForCurrentLog();
      this.protocolTick();
    };
    this.transport.onProtocolChange = () => {
      this.protocolTick();
    };
    this.transport.onLocalQueued = (docId, key, update) => {
      this.journalEntries = addJournalEntries(this.journalEntries, [
        { docId, key, update: encodeJournalUpdate(update) },
      ]);
      this.scheduleJournalSave();
    };
    this.transport.onRecordConfirmed = (keys) => {
      const before = this.journalEntries.length;
      this.journalEntries = removeJournalKeys(
        this.journalEntries,
        new Set(keys),
      );
      if (this.journalEntries.length !== before) this.scheduleJournalSave();
    };
    this.transport.onCompacted = () => {
      if (this.journalEntries.length === 0) return;
      this.journalEntries = [];
      this.scheduleJournalSave();
    };
    this.transport.onRepairStuck = (docId, reason) => {
      this.logger.warn(
        `publishing unsent history for "${docId}" stopped (${reason})`,
      );
      new Notice(
        reason === "unresolved"
          ? `Synqra Relay: history for "${docId}" is waiting for an update that has not arrived. If another device clears the log now, that history can be lost.`
          : `Synqra Relay: could not publish missing history for "${docId}". Deleted elements may reappear; check the transport view and Relay.`,
        12000,
      );
    };
    this.backups = new CompactionBackups(
      new AdapterBackupStorage(
        this.app.vault.adapter,
        backupDirectory(this.app.vault.configDir),
      ),
      BACKUP_LIMIT,
      () => this.logKey,
    );
    this.idleClear = new IdleLogClear({
      delayMs: IDLE_CLEAR_DELAY_MS,
      maxRetries: 5,
      isDrawingOpen: () => countExcalidrawViews(this.app) > 0,
      hasOpenedDrawing: () => this.sawDrawing,
      viewState: () => {
        const stats = this.transport.stats();
        if (!stats.sinkOpen) return "closed";
        return stats.loaded ? "ready" : "loading";
      },
      clear: () => this.compactTransportLog(false),
      timer: {
        schedule: (callback, delayMs) => window.setTimeout(callback, delayMs),
        cancel: (handle) => window.clearTimeout(handle),
      },
    });

    this.registerView(
      RELAY_TRANSPORT_VIEW_TYPE,
      (leaf) =>
        new RelayLogView(leaf, this.transport, () => this.scheduleIdleClear()),
    );
    this.addSettingTab(new SettingsTab(this.app, this));

    this.addCommand({
      id: "open-transport",
      name: "Open transport view",
      callback: () => {
        void this.openTransport().catch((error: unknown) => {
          this.logger.error("opening the transport view failed", error);
          new Notice("Synqra Relay: could not open the transport view.");
        });
      },
    });
    this.addCommand({
      id: "show-diagnostics",
      name: "Show diagnostics",
      callback: () => this.showDiagnostics(),
    });
    this.addCommand({
      id: "clear-transport-log",
      name: "Clear transport log",
      callback: () => {
        void this.clearTransportLog(true);
      },
    });
    this.addCommand({
      id: "restore-transport-log",
      name: "Restore transport log from backup",
      callback: () => {
        void this.restoreTransportLog();
      },
    });
    this.addCommand({
      id: "check-setup",
      name: "Check setup",
      callback: () => {
        void this.showSetupCheck();
      },
    });

    this.registerEvent(
      this.app.workspace.on("system3-relay:api-ready", () => {
        this.syncRelayRegistration(true);
        this.updateStatus();
      }),
    );
    this.registerEvent(
      this.app.workspace.on("file-open", () => this.activate()),
    );
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => this.activate()),
    );
    this.registerEvent(
      this.app.workspace.on("layout-change", () => this.scheduleIdleClear()),
    );

    const statusBar = this.addStatusBarItem();
    this.statusBar = statusBar;
    statusBar.addClass("synqra-relay-status");
    this.registerDomEvent(statusBar, "click", () => this.showDiagnostics());
    this.applyStatusVisibility();
    this.updateStatus();

    this.registerInterval(
      window.setInterval(() => this.updateStatus(), STATUS_REFRESH_MS),
    );
    this.registerInterval(
      window.setInterval(() => this.protocolTick(), PROTOCOL_TICK_MS),
    );

    this.app.workspace.onLayoutReady(() => {
      void this.start().catch((error: unknown) => {
        this.logger.error("startup failed", error);
        new Notice("Synqra Relay: startup failed. See the developer console.");
      });
    });
  }

  override onunload(): void {
    this.cancelIdleClear();
    void this.flushJournal();
    this.binding?.destroy();
    this.binding = null;

    if (this.registeredApi) {
      try {
        requestTextViewRemoval(
          this.registeredApi,
          PLUGIN_ID,
          RELAY_TRANSPORT_VIEW_TYPE,
        );
      } catch (error) {
        this.logger.warn("unregistering the transport view failed", error);
      }
      this.registeredApi = null;
    }

    this.app.workspace.detachLeavesOfType(RELAY_TRANSPORT_VIEW_TYPE);
    this.transport.destroy();
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.applyStatusVisibility();
    this.updateStatus();
    this.scheduleIdleClear();
  }

  /** Tell the user once per session why an opted-in auto-clear did not run. */
  private reportAutoClearFailure(reason: string): void {
    this.logger.warn(`automatic log clearing did not run: ${reason}`);
    if (this.autoClearFailureNoticed) return;
    this.autoClearFailureNoticed = true;
    new Notice(
      `Synqra Relay: automatic log clearing did not run. ${reason}`,
      10000,
    );
  }

  /**
   * Replace the append-only log with one full-state line per drawing.
   *
   * Automatic compaction is opt-in, runs only while no Excalidraw pane is
   * open on this device and the transport view is loaded, and is preceded by
   * a verified local backup. The rewrite itself is verified against the live
   * documents and rolled back if the view does not hold it exactly. Drawing
   * files are never touched.
   */
  async clearTransportLog(manual: boolean): Promise<boolean> {
    return (await this.compactTransportLog(manual)) === "cleared";
  }

  private async compactTransportLog(
    manual: boolean,
  ): Promise<LogClearOutcome> {
    if (this.clearingLog || this.restoringLog) {
      // A background clear may be between its backup write and its replace;
      // silence here would look like the click did nothing.
      if (manual) this.noticeMaintenanceBusy();
      return "busy";
    }
    if (!manual && (!this.settings.clearLogWhenIdle || !this.sawDrawing)) {
      return "unchanged";
    }

    const stats = this.transport.stats();
    if (!stats.sinkOpen) {
      if (manual) {
        new Notice(
          "Synqra Relay: open the transport view before clearing the log.",
        );
      }
      return "unavailable";
    }
    if (!stats.loaded) {
      if (manual) {
        new Notice(
          "Synqra Relay: the transport view is still loading; try again in a moment.",
        );
      }
      return "unavailable";
    }

    this.clearingLog = true;
    try {
      if (this.settings.multiDeviceProtocol) {
        return await this.fencedClear(manual);
      }
      if (!manual) {
        this.reportAutoClearFailure(
          "The multi-device clear protocol is paused; automatic clearing cannot run.",
        );
        return "failed";
      }
      new Notice(
        "Synqra Relay: the multi-device clear protocol is paused; this device cannot check other devices before clearing.",
        8000,
      );
      const outcome = await this.transport.compact({
        beforeReplace: async (original) => {
          await this.backups.create(
            original,
            this.settings.transportLogPath,
            "compact",
          );
        },
      });
      return this.handleCompactionOutcome(outcome, manual);
    } catch (error) {
      this.logger.error("compacting the transport log failed", error);
      if (manual) {
        new Notice(
          "Synqra Relay: could not clear the transport log. See the developer console.",
        );
      }
      return "failed";
    } finally {
      this.clearingLog = false;
      this.lastProgress = null;
      this.progressWallStart = null;
    }
  }

  /** The fenced clear: protocol negotiation, then the verified snapshot. */
  private async fencedClear(manual: boolean): Promise<LogClearOutcome> {
    const logPath = this.settings.transportLogPath;
    const hash = backupLogHash(logPath);
    const memory = this.settings.protocolMemory[hash];
    const entries = parseControlEntries(this.transport.controlEntries()).entries;
    const textEpoch = currentEpoch(entries).epoch;
    if (memory !== undefined && textEpoch < memory.epoch) {
      if (!manual) {
        this.reportAutoClearFailure(
          `The transport log is older than this device remembers (epoch ${textEpoch} < ${memory.epoch}). Automatic clearing is blocked.`,
        );
        return "failed";
      }
      const confirmed = await this.confirm(
        "Clear an older transport log?",
        `The log's epoch is lower than this device has seen before (${textEpoch} < ${memory.epoch}). It may be a stale copy, so another device's history could be replaced. Clear anyway?`,
        "Clear anyway",
      );
      if (!confirmed) return "unchanged";
    }

    const result = await runFencedClear(this.transport, {
      deviceId: this.settings.deviceId,
      sessionId: this.sessionId,
      manual,
      rememberedEpoch: memory?.epoch ?? 0,
      leaseMs: this.settings.clearLeaseMs,
      graceMs: this.settings.ackGraceMs,
      freezeMs: this.settings.clearFreezeMs,
      settleMs: DEFAULT_SETTLE_MS,
      beforeReplace: async (original) => {
        await this.backups.create(original, logPath, "compact");
      },
      confirmOverride: async (ignored, detail) => {
        if (!manual) return false;
        return await this.confirm(
          "Clear without every device?",
          `These devices have not acknowledged the clear: ${ignored
            .map(shortDeviceId)
            .join(", ")}. ${detail} Their unsent edits or deletions can be lost. Clear anyway and record them as skipped?`,
          "Clear anyway",
        );
      },
      onProgress: (progress) => {
        if (progress.phase === "collecting" && this.progressWallStart === null) {
          this.progressWallStart = Date.now();
        }
        this.lastProgress = progress;
        this.updateStatus();
      },
    });
    this.lastProgress = null;
    this.progressWallStart = null;

    switch (result.outcome) {
      case "compacted": {
        const roster = rosterFromEntries(
          parseControlEntries(this.transport.controlEntries()).entries,
        ).devices;
        this.settings.protocolMemory[hash] = {
          epoch: result.epoch ?? textEpoch + 1,
          devices: roster,
        };
        try {
          await this.saveSettings();
        } catch (error) {
          this.logger.warn("saving epoch memory failed", error);
        }
        if (manual) {
          new Notice(
            `Synqra Relay: transport log compacted and fenced at epoch ${result.epoch ?? textEpoch + 1}; the previous log is backed up locally. Drawing files are unchanged.`,
            8000,
          );
        }
        this.updateStatus();
        return "cleared";
      }
      case "already-compact":
        if (manual) {
          new Notice("Synqra Relay: the transport log is already compact.");
        }
        return "unchanged";
      case "refused-unsent":
        if (manual) {
          new Notice(
            "Synqra Relay: some drawings still hold history this device could not publish; the log was not changed. Check the transport view and try again.",
            10000,
          );
        } else {
          this.reportAutoClearFailure(
            "A drawing still holds history this device could not publish, so the log was not changed.",
          );
        }
        return "failed";
      case "refused-unresolved":
        if (manual) {
          new Notice(
            "Synqra Relay: a drawing is waiting for an update that has not arrived; the log was not changed.",
            10000,
          );
        } else {
          this.reportAutoClearFailure(
            "A drawing is waiting for a missing update, so the log was not changed.",
          );
        }
        return "failed";
      case "refused-unacked": {
        const names =
          (result.refusedDevices ?? []).map(shortDeviceId).join(", ") ||
          "another device";
        if (manual) {
          new Notice(
            `Synqra Relay: the log was not cleared because ${names} did not acknowledge. ${result.detail ?? ""}`.trim(),
            12000,
          );
        } else {
          this.reportAutoClearFailure(
            `Automatic clear needs acknowledgement from every known device; ${names} did not answer (${result.detail ?? "no ack"}).`,
          );
        }
        return "failed";
      }
      case "refused-audit":
        if (manual) {
          new Notice(
            `Synqra Relay: the log was not cleared because this device does not hold an earlier base. ${result.detail ?? ""} Use Restore from backup in settings.`,
            15000,
          );
        } else {
          this.reportAutoClearFailure(
            "This device does not hold an earlier base the clear would delete, so automatic clear is blocked.",
          );
        }
        return "failed";
      case "refused-locked":
        if (manual) {
          new Notice(
            "Synqra Relay: the log has encrypted lines this passphrase cannot read, so it was not cleared. Set the same passphrase on every device or restore a backup.",
            12000,
          );
        } else {
          this.reportAutoClearFailure(
            "Encrypted log lines cannot be read with this passphrase, so automatic clear is blocked.",
          );
        }
        return "failed";
      case "refused-roster-full":
        if (manual) {
          new Notice(
            "Synqra Relay: too many devices (more than 16) are listed in this log. Forget old devices in settings before clearing.",
            12000,
          );
        } else {
          this.reportAutoClearFailure(
            "The device roster is full (more than 16 devices), so automatic clear is blocked.",
          );
        }
        return "failed";
      default:
        return this.handleCompactionOutcome(result.outcome, manual);
    }
  }

  private handleCompactionOutcome(
    outcome: CompactionOutcome,
    manual: boolean,
  ): LogClearOutcome {
    switch (outcome) {
      case "compacted":
        if (manual) {
          new Notice(
            "Synqra Relay: transport log compacted; the previous log is backed up locally. Drawing files are unchanged.",
          );
        }
        this.updateStatus();
        return "cleared";
      case "already-compact":
        if (manual) {
          new Notice("Synqra Relay: the transport log is already compact.");
        }
        return "unchanged";
      case "busy":
        if (manual) {
          new Notice(
            "Synqra Relay: the log is still settling. Try again in a moment.",
          );
        }
        return "busy";
      case "unavailable":
        if (manual) {
          new Notice(
            "Synqra Relay: open or reopen the transport view before clearing the log.",
          );
        }
        return "unavailable";
      case "locked":
        if (manual) {
          new Notice(
            "Synqra Relay: the log has encrypted lines this passphrase cannot read, so it was not cleared. Set the same passphrase or restore a backup.",
            12000,
          );
        } else {
          this.reportAutoClearFailure(
            "Encrypted log lines cannot be read with this passphrase, so the log was not cleared.",
          );
        }
        return "failed";
      case "backup-failed":
        if (manual) {
          new Notice(
            "Synqra Relay: could not write and verify a local backup, so the log was not changed.",
          );
        } else {
          this.reportAutoClearFailure(
            "The pre-clear backup could not be verified, so the log was not changed.",
          );
        }
        return "failed";
      case "verification-failed":
        if (manual) {
          new Notice(
            "Synqra Relay: the compacted log did not verify, so the log was not changed.",
          );
        } else {
          this.reportAutoClearFailure(
            "The compacted log did not verify, so the log was not changed.",
          );
        }
        return "failed";
      case "rolled-back":
        if (manual) {
          new Notice(
            "Synqra Relay: the compacted log did not verify; the previous log was restored.",
          );
        } else {
          this.reportAutoClearFailure(
            "The compacted log did not verify; the previous log was restored.",
          );
        }
        return "failed";
      case "rollback-failed":
        new Notice(
          "Synqra Relay: clearing failed and the automatic rollback could not be verified. Use Restore from backup in settings.",
          15000,
        );
        this.logger.error("compaction rollback could not be verified");
        return "failed";
    }
  }

  /** One clear or restore at a time; a second attempt must say so. */
  private noticeMaintenanceBusy(): void {
    new Notice(
      "Synqra Relay: a clear or restore is already running; try again in a moment.",
    );
  }

  async openTransport(): Promise<void> {
    const file = await this.ensureLogFile();
    if (!file) return;

    const existing =
      this.app.workspace.getLeavesOfType(RELAY_TRANSPORT_VIEW_TYPE)[0];
    if (existing) {
      const openFile = (existing.view as { file?: TFile | null }).file;
      if (openFile?.path !== file.path) {
        const switched = await this.switchTransportLeaf(
          existing,
          file.path,
          openFile?.path,
          true,
        );
        if (!switched) return;
      }
      await this.app.workspace.revealLeaf(existing);
      this.finishOpening();
      return;
    }

    const leaf =
      this.app.workspace.getRightLeaf(false) ??
      this.app.workspace.getRightLeaf(true);
    if (!leaf) {
      new Notice("Synqra Relay: no sidebar leaf is available.");
      return;
    }

    // A closed transport view leaves the drawing binding alive. Release it
    // before a new view loads; the view itself resets documents only when the
    // log path actually changed, so queued updates for the same log survive.
    this.binding?.destroy();
    this.binding = null;

    try {
      await leaf.setViewState({
        type: RELAY_TRANSPORT_VIEW_TYPE,
        active: false,
        state: { file: file.path },
      });
    } catch (error) {
      this.logger.error("opening the transport view failed", error);
      this.ensureBinding();
      this.activate();
      this.updateStatus();
      new Notice("Synqra Relay: could not open the transport view.");
      return;
    }
    await this.app.workspace.revealLeaf(leaf);
    this.finishOpening();
  }

  /**
   * Save a new log path and apply it to an already-open transport view.
   * Changes are serialized so a second edit cannot overtake the first, and a
   * refused path restores the previous setting instead of leaving the view on
   * one log and the settings on another.
   */
  changeTransportLogPath(next: string): Promise<LogPathSwitchResult> {
    const run = this.pathChangeQueue.then(() =>
      this.changeTransportLogPathNow(next),
    );
    // Keep the queue alive after a rejected change; the caller still sees it.
    this.pathChangeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async changeTransportLogPathNow(
    next: string,
  ): Promise<LogPathSwitchResult> {
    const previous = this.settings.transportLogPath;
    if (next === previous) return await this.applyTransportLogPathNow();

    // If the setting and the open view ever diverged, roll back to the file
    // that is actually loaded so the two cannot stay inconsistent.
    const open = this.app.workspace.getLeavesOfType(RELAY_TRANSPORT_VIEW_TYPE)[0];
    const openPath = (open?.view as { file?: TFile | null } | undefined)?.file
      ?.path;
    const restorePath = openPath ?? previous;

    this.settings.transportLogPath = next;
    try {
      await this.saveSettings();
    } catch (error) {
      this.logger.error("saving the new transport log path failed", error);
      this.settings.transportLogPath = previous;
      new Notice("Synqra Relay: could not save the new log path.");
      return "failed";
    }

    let result: LogPathSwitchResult;
    try {
      result = await this.applyTransportLogPathNow();
    } catch (error) {
      this.logger.error("applying the transport log path failed", error);
      result = "failed";
    }
    if (result === "failed") {
      this.settings.transportLogPath = restorePath;
      try {
        await this.saveSettings();
      } catch (error) {
        this.logger.error("restoring the transport log path failed", error);
      }
    }
    return result;
  }

  /**
   * Switch an already-open transport view to the configured log, without
   * revealing the sidebar. The caller has already saved the setting.
   */
  private async applyTransportLogPathNow(): Promise<LogPathSwitchResult> {
    const existing =
      this.app.workspace.getLeavesOfType(RELAY_TRANSPORT_VIEW_TYPE)[0];
    if (!existing) return "no-view";

    try {
      const file = await this.ensureLogFile();
      if (!file) return "failed";

      const openFile = (existing.view as { file?: TFile | null }).file;
      if (openFile?.path !== file.path) {
        const previousDrawing = this.binding?.boundPath() ?? null;
        const switched = await this.switchTransportLeaf(
          existing,
          file.path,
          openFile?.path,
          false,
        );
        if (!switched) {
          this.rebindDrawing(previousDrawing);
          return "failed";
        }
        this.finishOpening();
        this.rebindDrawing(previousDrawing);
        return "switched";
      }
      this.finishOpening();
      return "switched";
    } catch (error) {
      this.logger.error("applying the transport log path failed", error);
      new Notice(
        "Synqra Relay: could not switch the transport log. See the developer console.",
      );
      return "failed";
    }
  }

  /**
   * Reuse `leaf` for `path`. The previous documents are released before the
   * file changes. On failure the previous file and setting are restored and
   * the binding is rebuilt, so the open view is never left half-switched.
   */
  private async switchTransportLeaf(
    leaf: WorkspaceLeaf,
    path: string,
    previousPath: string | undefined,
    active: boolean,
  ): Promise<boolean> {
    this.binding?.destroy();
    this.binding = null;
    // Persist updates queued for the old log before its documents are reset.
    await this.flushJournal();
    this.transport.reset();
    try {
      await leaf.setViewState({
        type: RELAY_TRANSPORT_VIEW_TYPE,
        active,
        state: { file: path },
      });
      return true;
    } catch (error) {
      this.logger.error("switching the transport log failed", error);
      if (previousPath) {
        try {
          await leaf.setViewState({
            type: RELAY_TRANSPORT_VIEW_TYPE,
            active,
            state: { file: previousPath },
          });
        } catch (restoreError) {
          this.logger.error(
            "restoring the previous transport log failed",
            restoreError,
          );
        }
        // Restore the setting even if the old view could not be reloaded; the
        // notice must not claim a path the setting does not hold.
        this.settings.transportLogPath = previousPath;
        try {
          await this.saveSettings();
        } catch (saveError) {
          this.logger.error(
            "saving the restored transport log path failed",
            saveError,
          );
        }
      }
      this.ensureBinding();
      this.activate();
      this.updateStatus();
      new Notice(
        previousPath
          ? "Synqra Relay: could not open the new transport log; kept the previous one. Reload Obsidian if the view looks stale."
          : "Synqra Relay: could not open the transport log. Reload Obsidian and try again.",
      );
      return false;
    }
  }

  /** Rebind the drawing that was active before a settings-initiated switch. */
  private rebindDrawing(path: string | null): void {
    if (!path) return;
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return;
    const binding = this.binding;
    if (!binding) return;
    void binding.activateForFile(file).catch((error: unknown) => {
      this.logger.warn("rebinding the drawing after the log switch failed", error);
    });
  }

  /** Register the view and bind whatever file is active after opening it. */
  private finishOpening(): void {
    this.syncRelayRegistration(true);
    this.ensureBinding();
    this.activate();
    this.updateStatus();
    // The view may have opened after the last drawing closed. Now that it is
    // loading, the idle scheduler can wait for it and compact.
    this.scheduleIdleClear();
  }

  showDiagnostics(): void {
    void this.openDiagnostics();
  }

  private async openDiagnostics(): Promise<void> {
    const relay = inspectRelay(this.app);
    const stats = this.transport.stats();
    // A closed or loading view cannot answer for the log's current state.
    const states = stats.loaded ? this.transport.documentStates() : null;
    const unsent = states?.filter((state) => !state.unsent.empty) ?? [];
    const unsentTombstones = unsent.reduce(
      (total, state) => total + state.unsent.tombstones.length,
      0,
    );
    const unsentUnresolved = unsent.filter(
      (state) => state.unsent.unresolved,
    ).length;
    let backupCount = 0;
    let backupUnreadable = 0;
    let backupLatest: string | null = null;
    try {
      const currentHash = backupLogHash(this.settings.transportLogPath);
      const { entries, unreadable } = await this.backups.listWithSkipped();
      const backups = entries.filter(
        (entry) => entry.logHash === currentHash,
      );
      backupCount = backups.length;
      backupUnreadable = unreadable.filter(
        (name) => parseBackupName(name)?.logHash === currentHash,
      ).length;
      const latest = backups[0];
      if (latest) {
        backupLatest = `${latest.createdAt} (${backupReasonLabel(
          latest.reason,
        )}, ${latest.records} records)`;
      }
    } catch (error) {
      this.logger.warn("listing local backups failed", error);
    }
    const text = diagnosticsText({
      version: this.manifest.version,
      relayAvailable: relay.available,
      relayReason: relay.reason,
      relayUser: relay.currentUser?.name ?? null,
      registrationRequested: this.relayRegistrationRequested,
      viewOpen: stats.sinkOpen,
      loaded: stats.loaded,
      logPath: this.settings.transportLogPath,
      lines: stats.lines,
      docs: stats.docs,
      applied: stats.applied,
      skipped: stats.skipped,
      retries: stats.retries,
      dropped: stats.dropped,
      repaired: stats.repaired,
      stuckRepairs: stats.stuckRepairs,
      unsentDocuments: states ? unsent.length : undefined,
      unsentTombstones: states ? unsentTombstones : undefined,
      unsentUnresolved: states ? unsentUnresolved : undefined,
      pending: stats.pending,
      clearLogWhenIdle: this.settings.clearLogWhenIdle,
      backupCount,
      backupUnreadable,
      backupLatest,
      backupFolder: backupDirectory(this.app.vault.configDir),
      relayVersion: relayPluginVersion(this.app),
      obsidianVersion: apiVersion,
      logBytes: stats.bytes ?? 0,
      logLevel: logSizeStatus(stats.lines, stats.bytes ?? 0).level,
      encryptionEnabled: this.settings.logPassphrase.length > 0,
      lockedLines: stats.locked ?? 0,
      documents: stats.loaded ? this.transport.documentReports() : undefined,
      protocol: this.protocolDiagnostic(),
    });
    new DiagnosticsModal(this.app, text).open();
  }

  /** Offer the local pre-clear and pre-restore copies, newest first. */
  async restoreTransportLog(): Promise<void> {
    if (this.clearingLog || this.restoringLog) {
      this.noticeMaintenanceBusy();
      return;
    }
    const stats = this.transport.stats();
    if (!stats.sinkOpen || !stats.loaded) {
      new Notice(
        "Synqra Relay: open or reopen the transport view and wait for it to load before restoring.",
      );
      return;
    }

    let entries: BackupEntry[];
    let unreadable: string[];
    try {
      ({ entries, unreadable } = await this.backups.listWithSkipped());
    } catch (error) {
      this.logger.error("listing local backups failed", error);
      new Notice(
        "Synqra Relay: could not read the local backups. See the developer console.",
      );
      return;
    }
    if (unreadable.length > 0) {
      this.logger.warn(
        `could not read ${unreadable.length} local backup(s): ${unreadable.join(", ")}`,
      );
    }
    if (entries.length === 0) {
      new Notice(
        unreadable.length > 0
          ? `Synqra Relay: ${unreadable.length} backup file(s) exist but could not be read; nothing was changed.`
          : "Synqra Relay: no local backups yet. One is written before every clear or restore.",
      );
      return;
    }
    new BackupRestoreModal(
      this.app,
      entries,
      backupLogHash(this.settings.transportLogPath),
      unreadable.length,
      (entry) => {
        void this.restoreBackup(entry);
      },
    ).open();
  }

  private async restoreBackup(entry: BackupEntry): Promise<void> {
    if (this.clearingLog || this.restoringLog) {
      this.noticeMaintenanceBusy();
      return;
    }
    // Hold the guard across the read and the pre-restore backup too, so a
    // clear cannot start between them.
    this.restoringLog = true;
    try {
      await this.applyBackup(entry);
    } finally {
      this.restoringLog = false;
    }
  }

  /** Runs with the restore guard held, so a clear cannot interleave. */
  private async applyBackup(entry: BackupEntry): Promise<void> {
    const stats = this.transport.stats();
    if (!stats.sinkOpen || !stats.loaded) {
      new Notice(
        "Synqra Relay: open or reopen the transport view and wait for it to load before restoring.",
      );
      return;
    }

    let text: string | null;
    try {
      text = await this.backups.read(entry.name);
    } catch (error) {
      this.logger.error("reading a local backup failed", error);
      new Notice("Synqra Relay: could not read that backup.");
      return;
    }
    if (text === null) {
      new Notice("Synqra Relay: that backup is no longer there.");
      return;
    }

    let result: RestoreResult;
    try {
      result = await this.transport.restore(text, {
        beforeReplace: async (current) => {
          await this.backups.create(
            current,
            this.settings.transportLogPath,
            "restore",
            new Date(),
            // The pre-restore copy must not prune the backup being restored.
            entry.name,
          );
        },
      });
    } catch (error) {
      this.logger.error("restoring the transport log failed", error);
      new Notice(
        "Synqra Relay: could not restore the log. See the developer console.",
      );
      return;
    }

    switch (result.outcome) {
      case "restored":
        new Notice(
          `Synqra Relay: merged ${result.added} record(s) from the backup into the log; the current log was kept.${skippedLines(result.skipped)}`,
          8000,
        );
        this.updateStatus();
        return;
      case "already-present":
        new Notice(
          `Synqra Relay: the log already contains every usable record in that backup.${skippedLines(result.skipped)}`,
        );
        return;
      case "unreadable":
        new Notice(
          `Synqra Relay: that backup has no readable records; ${result.skipped} unreadable line(s) were skipped. The log was not changed.`,
          8000,
        );
        return;
      case "locked":
        new Notice(
          "Synqra Relay: the log has encrypted lines this passphrase cannot read, so it was not restored. Set the same passphrase or restore a backup.",
          10000,
        );
        return;
      case "busy":
        new Notice(
          "Synqra Relay: the log is still settling. Try the restore again in a moment.",
        );
        return;
      case "unavailable":
        new Notice(
          "Synqra Relay: open or reopen the transport view and wait for it to load before restoring.",
        );
        return;
      case "backup-failed":
        new Notice(
          "Synqra Relay: could not write the pre-restore backup, so the log was not changed.",
        );
        return;
      case "rolled-back":
        new Notice(
          "Synqra Relay: the restored log did not verify; the previous log was restored.",
        );
        return;
      case "rollback-failed":
        new Notice(
          "Synqra Relay: the restore failed and the rollback could not be verified. The backup is still on disk; reload Obsidian and inspect the log.",
          15000,
        );
        return;
    }
  }

  private async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    if (this.settings.openTransportOnStart) {
      await this.openTransport();
    } else {
      await this.ensureLogFile();
      this.syncRelayRegistration(true);
    }

    this.ensureBinding();
    this.activate();
    this.updateStatus();
    this.scheduleIdleClear();
  }

  private ensureBinding(): ExcalidrawBinding {
    if (!this.binding) {
      this.binding = new ExcalidrawBinding(
        this.app,
        this.transport,
        this.logger,
      );
    }
    return this.binding;
  }

  private activate(): void {
    const binding = this.binding;
    if (!binding) return;
    const file = this.app.workspace.getActiveFile();
    void binding
      .activateForFile(file)
      .then(() => this.updateStatus())
      .catch((error: unknown) => {
        this.logger.warn("activating the drawing binding failed", error);
      });
  }

  private syncRelayRegistration(force: boolean): void {
    const snapshot = inspectRelay(this.app);
    if (!snapshot.available || !snapshot.canRegister) {
      this.relayRegistrationRequested = false;
      return;
    }

    const api = resolveRelayApi(this.app);
    if (!api) {
      this.relayRegistrationRequested = false;
      return;
    }
    if (!force && api === this.registeredApi) return;

    try {
      const requested = requestTextViewRegistration(
        api,
        PLUGIN_ID,
        RELAY_TRANSPORT_VIEW_TYPE,
      );
      this.relayRegistrationRequested = requested;
      if (requested) this.registeredApi = api;
    } catch (error) {
      this.relayRegistrationRequested = false;
      this.logger.warn("registering the transport view failed", error);
    }
  }

  /** Resolve or create the log; refusals are explained by the seam. */
  private async ensureLogFile(): Promise<TFile | null> {
    return await ensureTransportLog({
      configuredPath: this.settings.transportLogPath,
      vault: this.app.vault,
      logger: this.logger,
      persistPath: async (path: string) => {
        this.settings.transportLogPath = path;
        await this.saveSettings();
      },
    });
  }

  private applyLogKey(): void {
    const passphrase = this.settings.logPassphrase;
    if (passphrase.length === 0) {
      this.logKey = null;
      this.transport.setLogKey(null);
      return;
    }
    try {
      this.logKey = deriveLogKey(passphrase);
      this.transport.setLogKey(this.logKey);
    } catch (error) {
      this.logKey = null;
      this.transport.setLogKey(null);
      this.logger.warn("deriving the log key failed", error);
    }
  }

  /** Save a new passphrase and use it for log lines written from now on. */
  async setLogPassphrase(value: string): Promise<void> {
    if (value === this.settings.logPassphrase) return;
    this.settings.logPassphrase = value;
    await this.saveSettings();
    this.applyLogKey();
    new Notice(
      value.length > 0
        ? "Synqra Relay: log encryption is on for new lines. Use the same passphrase on every device. Clear the log to rewrite older lines with it."
        : "Synqra Relay: log encryption is off for new lines. Existing encrypted lines still need their passphrase to be read.",
      10000,
    );
    this.updateStatus();
  }

  /**
   * Peer side of the protocol, run every 250 ms and after each log ingest:
   * announce this session, answer proposals, remember epochs and warn once
   * when the log grows large.
   */
  private protocolTick(): void {
    if (this.protocolTicking) return;
    if (!this.settings.multiDeviceProtocol) return;
    const stats = this.transport.stats();
    if (!stats.loaded) return;
    this.protocolTicking = true;
    try {
      const logPath = this.settings.transportLogPath;
      const hash = backupLogHash(logPath);
      const parsed = parseControlEntries(this.transport.controlEntries());
      const info = currentEpoch(parsed.entries);
      const roster = rosterFromEntries(parsed.entries).devices;
      const memory = this.settings.protocolMemory[hash];
      if (!memory || info.epoch > memory.epoch) {
        this.settings.protocolMemory[hash] = {
          epoch: info.epoch,
          devices: roster,
        };
        void this.saveSettings().catch((error: unknown) => {
          this.logger.warn("saving epoch memory failed", error);
        });
      }
      if (
        memory !== undefined &&
        info.epoch < memory.epoch &&
        !this.rollbackNoticed.has(hash)
      ) {
        this.rollbackNoticed.add(hash);
        new Notice(
          `Synqra Relay: the transport log is older than this device remembers (epoch ${info.epoch} < ${memory.epoch}). Automatic clearing is blocked; restore a backup or confirm a manual clear.`,
          12000,
        );
      }
      if (!this.helloWritten.has(logPath)) {
        this.helloWritten.add(logPath);
        this.transport.appendControl({
          k: "h",
          v: 2,
          d: this.settings.deviceId,
          s: this.sessionId,
          t: Date.now(),
        });
      }
      const result = acknowledgeProposals(
        this.transport,
        {
          deviceId: this.settings.deviceId,
          sessionId: this.sessionId,
          freezeMs: this.settings.clearFreezeMs,
          ackGraceMs: this.settings.ackGraceMs,
        },
        this.protocolAnswered,
        this.protocolFirstSeen,
      );
      if (result.acked.length > 0 || result.refused.length > 0) {
        this.updateStatus();
      }
    } catch (error) {
      this.logger.warn("multi-device protocol tick failed", error);
    } finally {
      this.protocolTicking = false;
    }
  }

  private protocolDiagnostic(): ProtocolDiagnostic {
    const parsed = parseControlEntries(this.transport.controlEntries());
    const info = currentEpoch(parsed.entries);
    const roster = rosterFromEntries(parsed.entries).devices;
    const memory =
      this.settings.protocolMemory[backupLogHash(this.settings.transportLogPath)];
    let acknowledged = 0;
    let expected = 0;
    const proposals = parsed.entries.filter(
      (entry): entry is ProposalEntry => entry.k === "p",
    );
    const last = proposals[proposals.length - 1];
    if (last) {
      const others = roster.filter((id) => id !== last.d);
      expected = others.length;
      const latest = new Map<string, AckEntry>();
      for (const ack of acksFor(parsed.entries, last.e, last.n)) {
        if (ack.d !== last.d) latest.set(ack.d, ack);
      }
      const summaries = new Map<string, StateSummary>();
      if (this.transport.stats().loaded) {
        for (const state of this.transport.documentStates()) {
          if (!isControlDoc(state.docId)) {
            summaries.set(state.docId, state.summary);
          }
        }
      }
      acknowledged = others.filter((id) => {
        const ack = latest.get(id);
        return ack !== undefined && ackUsable(summaries, ack);
      }).length;
    }
    let clearing: string | null = null;
    const progress = this.lastProgress;
    if (progress && progress.phase !== "idle" && progress.phase !== "done") {
      if (progress.phase === "collecting") {
        const wall =
          this.progressWallStart !== null
            ? new Date(this.progressWallStart).toLocaleTimeString()
            : "now";
        clearing = `proposed at ${wall}, ${progress.acknowledged} of ${progress.expected} acknowledged`;
      } else if (progress.phase === "clearing") {
        clearing = "clearing (writing the snapshot)";
      } else {
        clearing = "settling";
      }
    }
    return {
      enabled: this.settings.multiDeviceProtocol,
      epoch: info.epoch,
      parentEpoch: info.parent,
      seenEpoch: Math.max(info.epoch, memory?.epoch ?? 0),
      roster,
      selfId: this.settings.deviceId.length > 0 ? this.settings.deviceId : null,
      acknowledged,
      expected,
      clearing,
      ignored: parsed.ignored,
      rollback: memory !== undefined && info.epoch < memory.epoch,
    };
  }

  /** Devices known to the log, for the settings panel. */
  protocolDeviceStatuses(): DeviceStatus[] {
    const entries = parseControlEntries(this.transport.controlEntries()).entries;
    return deviceStatuses(entries);
  }

  /** Append a retire entry for a device the user wants to forget. */
  forgetProtocolDevice(deviceId: string): void {
    const stats = this.transport.stats();
    if (!stats.sinkOpen || !stats.loaded) {
      new Notice(
        "Synqra Relay: open the transport view before changing the device list.",
      );
      return;
    }
    const entries = parseControlEntries(this.transport.controlEntries()).entries;
    const info = currentEpoch(entries);
    this.transport.appendControl({
      k: "r",
      v: 2,
      e: info.epoch,
      d: this.settings.deviceId,
      x: deviceId,
      t: Date.now(),
    });
    this.updateStatus();
    new Notice(
      `Synqra Relay: forgot device ${shortDeviceId(deviceId)}. It can join again with a new hello.`,
    );
  }

  /** Show the setup check: Relay, log, view and shared-folder hints. */
  async showSetupCheck(): Promise<void> {
    const relay = inspectRelay(this.app);
    let sharedFolders: string[] | null = null;
    try {
      const adapter = this.app.vault.adapter;
      const relayDataPath = normalizePath(
        `${this.app.vault.configDir}/plugins/system3-relay/data.json`,
      );
      if (await adapter.exists(relayDataPath)) {
        const raw: unknown = JSON.parse(await adapter.read(relayDataPath));
        sharedFolders = sharedFoldersFromRelayData(raw);
      }
    } catch (error) {
      this.logger.warn("reading Relay folder settings failed", error);
    }
    let logExists = false;
    try {
      const file = this.app.vault.getAbstractFileByPath(
        normalizePath(this.settings.transportLogPath),
      );
      logExists = file instanceof TFile;
    } catch {
      logExists = false;
    }
    const stats = this.transport.stats();
    const items = checkRelaySetup({
      relayAvailable: relay.available,
      relayVersion: relayPluginVersion(this.app),
      relayReason: relay.reason,
      currentUser: relay.currentUser?.name ?? null,
      logPath: this.settings.transportLogPath,
      logExists,
      viewOpen: stats.sinkOpen,
      logLoaded: stats.loaded,
      sharedFolders,
    });
    new DiagnosticsModal(this.app, setupCheckText(items)).open();
  }

  private confirm(
    title: string,
    body: string,
    confirmText: string,
  ): Promise<boolean> {
    return new Promise((resolve) => {
      new ConfirmModal(this.app, {
        title,
        body,
        confirmText,
        onConfirm: () => resolve(true),
        onCancel: () => resolve(false),
      }).open();
    });
  }

  private journalFor(logPath: string): FileJournalStorage {
    const path = normalizePath(
      `${this.app.vault.configDir}/plugins/synqra-relay/unsent/${backupLogHash(logPath)}.json`,
    );
    return new FileJournalStorage(this.app.vault.adapter, path);
  }

  private scheduleJournalSave(): void {
    if (this.journalSaveTimer !== null) return;
    this.journalSaveTimer = window.setTimeout(() => {
      this.journalSaveTimer = null;
      void this.flushJournal();
    }, 200);
  }

  private flushJournal(): Promise<void> {
    if (this.journalSaveTimer !== null) {
      window.clearTimeout(this.journalSaveTimer);
      this.journalSaveTimer = null;
    }
    const path = this.journalPathKey ?? this.settings.transportLogPath;
    const storage = this.journalFor(path);
    const empty = this.journalEntries.length === 0;
    const text = serializeJournal(this.journalEntries);
    this.journalWrite = this.journalWrite
      .then(async () => {
        if (empty) await storage.remove();
        else await storage.write(text);
      })
      .catch((error: unknown) => {
        if (this.journalWarned) return;
        this.journalWarned = true;
        this.logger.warn("saving the unsent update journal failed", error);
      });
    return this.journalWrite;
  }

  /** Restore queued updates from the local journal after the log loaded. */
  private async loadJournalForCurrentLog(): Promise<void> {
    const logPath = this.settings.transportLogPath;
    if (this.journalPathKey !== logPath) {
      await this.flushJournal();
      this.journalPathKey = logPath;
      this.journalEntries = [];
    }
    let text: string | null = null;
    try {
      text = await this.journalFor(logPath).read();
    } catch {
      text = null;
    }
    const onDisk = text ? parseJournal(text) : [];
    const remaining = onDisk.filter(
      (entry) => !this.transport.hasSeenKey(entry.key),
    );
    this.journalEntries = addJournalEntries(this.journalEntries, remaining);
    if (remaining.length > 0) this.transport.restoreQueuedUpdates(remaining);
    if (remaining.length !== onDisk.length) this.scheduleJournalSave();
  }

  private updateStatus(): void {
    if (countExcalidrawViews(this.app) > 0) this.sawDrawing = true;
    const stats = this.transport.stats();
    if (stats.loaded) {
      const size = logSizeStatus(stats.lines, stats.bytes ?? 0);
      if (size.level !== this.warnedLogSize) {
        this.warnedLogSize = size.level;
        if (size.message) new Notice(size.message, 10000);
      }
    } else if (this.warnedLogSize !== "ok") {
      this.warnedLogSize = "ok";
    }
    const statusBar = this.statusBar;
    if (!statusBar) return;

    const relay = inspectRelay(this.app);
    const input = {
      relayAvailable: relay.available,
      registrationRequested: this.relayRegistrationRequested,
      viewOpen: stats.sinkOpen,
      loaded: stats.loaded,
      docs: stats.docs,
      skipped: stats.skipped,
      dropped: stats.dropped,
    };
    statusBar.setText(statusText(input));
    statusBar.setAttribute("aria-label", statusTooltip(input));
    this.applyStatusVisibility();
  }

  private applyStatusVisibility(): void {
    if (!this.statusBar) return;
    this.statusBar.style.display = this.settings.showStatusBar ? "" : "none";
  }

  private scheduleIdleClear(): void {
    if (!this.settings.clearLogWhenIdle) {
      this.idleClear.cancel();
      return;
    }
    if (countExcalidrawViews(this.app) > 0) this.sawDrawing = true;
    this.idleClear.request();
  }

  private cancelIdleClear(): void {
    this.idleClear?.cancel();
  }
}
