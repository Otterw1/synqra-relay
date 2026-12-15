import { Modal, Setting, type App } from "obsidian";
import {
  backupReasonLabel,
  type BackupEntry,
} from "../relay/CompactionBackup";

function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Lists the local pre-clear and pre-restore copies, newest first. */
export class BackupRestoreModal extends Modal {
  constructor(
    app: App,
    private readonly entries: readonly BackupEntry[],
    private readonly currentLogHash: string,
    /** Backup files that exist but could not be read, so are not listed. */
    private readonly unreadableCount: number,
    private readonly choose: (entry: BackupEntry) => void,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.titleEl.setText("Restore transport log from backup");
    this.contentEl.createEl("p", {
      text: "A restore appends only the records the current log is missing. It keeps everything already in the log, writes a verified pre-restore backup first, and refuses while a line is unconfirmed.",
    });

    if (this.entries.some((entry) => entry.logHash !== this.currentLogHash)) {
      this.contentEl.createEl("p", {
        cls: "setting-item-description",
        text: "Copies marked 'from a different log path' belong to another transport log. Merging one adds its records to this log and can bring back old drawing state; use it only to recover that log.",
      });
    }

    if (this.unreadableCount > 0) {
      this.contentEl.createEl("p", {
        cls: "setting-item-description",
        text: `${this.unreadableCount} backup file(s) in this folder could not be read and are not listed. They were left in place.`,
      });
    }

    for (const entry of this.entries) {
      const fromOtherLog = entry.logHash !== this.currentLogHash;
      const details = [
        backupReasonLabel(entry.reason),
        `${entry.records} records`,
        entry.skipped > 0 ? `${entry.skipped} unreadable` : null,
        sizeText(entry.bytes),
        fromOtherLog
          ? `from a different log path (file: ${entry.logLabel})`
          : entry.logLabel,
      ]
        .filter((part): part is string => part !== null)
        .join(" - ");
      new Setting(this.contentEl)
        .setName(`${entry.createdAt} UTC`)
        .setDesc(details)
        .addButton((button) =>
          button
            .setButtonText(fromOtherLog ? "Merge anyway" : "Merge")
            .setCta()
            .onClick(() => {
              this.close();
              this.choose(entry);
            }),
        );
    }

    this.contentEl.createEl("p", {
      cls: "setting-item-description",
      text: "Backups live in this plugin's configuration folder, which normally sits outside the folders Relay shares; the plugin cannot verify which folders those are, so keep it unshared. They use the log's format: plaintext unless encryption was on, and an encrypted backup needs the same passphrase. Relay carries only files in the folders it shares.",
    });
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}
