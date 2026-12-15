import {
  AbstractInputSuggest,
  Notice,
  PluginSettingTab,
  Setting,
  TFolder,
  type App,
} from "obsidian";
import type SynqraRelayPlugin from "../main";
import { BACKUP_LIMIT } from "../relay/CompactionBackup";
import { backupDirectory } from "../relay/VaultBackups";
import { ConfirmModal } from "../ui/ConfirmModal";
import { folderQuery } from "./folderQuery";
import { folderSelectionPath } from "./folderSelection";
import { DEFAULT_SETTINGS, normalizeLogPath } from "./Settings";

/** Pick a folder; the current log file name is kept inside it. */
class FolderSuggest extends AbstractInputSuggest<TFolder> {
  constructor(
    app: App,
    inputEl: HTMLInputElement,
    private readonly choose: (folder: TFolder) => void,
  ) {
    super(app, inputEl);
  }

  protected override getSuggestions(query: string): TFolder[] {
    const needle = folderQuery(query).toLowerCase();
    const folders = this.app.vault
      .getAllLoadedFiles()
      .filter((file): file is TFolder => file instanceof TFolder)
      .filter(
        (folder) =>
          needle.length === 0 || folder.path.toLowerCase().includes(needle),
      );
    folders.sort((a, b) => a.path.localeCompare(b.path));
    return folders.slice(0, 50);
  }

  override renderSuggestion(folder: TFolder, el: HTMLElement): void {
    el.setText(folder.path === "/" ? "/ (vault root)" : folder.path);
  }

  override selectSuggestion(folder: TFolder): void {
    this.choose(folder);
    this.close();
  }
}

type PathInput = { setValue(value: string): void };

export class SettingsTab extends PluginSettingTab {
  private draftLogPath: string | null = null;
  private draftPassphrase: string | null = null;
  private folderSuggest: FolderSuggest | null = null;
  private pathRequest = 0;

  constructor(
    app: App,
    private readonly plugin: SynqraRelayPlugin,
  ) {
    super(app, plugin);
  }

  override display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl).setName("Transport").setHeading();

    const warning = containerEl.createDiv({ cls: "synqra-relay-warning" });
    warning.createEl("strong", {
      text: "The log file must live in a folder Relay shares.",
    });
    warning.createEl("p", {
      text: "Relay's public API cannot tell this plugin which folders are shared. If the log is outside a shared folder, the view still saves locally but nothing reaches another device. The log contains base64-encoded drawing data unless a passphrase is set; anyone who can read the shared folder can read unencrypted lines.",
    });

    new Setting(containerEl)
      .setName("Transport log file")
      .setDesc(
        "Markdown file that carries the Yjs updates. Type a path or pick a folder below; the current file name is kept. The path is normalized when you leave the field, and an already-open transport view switches to it immediately. If the file is missing or holds only a header at startup, a same-named log with the transport header elsewhere in the vault is adopted. A file without that header is refused rather than appended to.",
      )
      .addText((text) => {
        text
          .setPlaceholder(DEFAULT_SETTINGS.transportLogPath)
          .setValue(this.draftLogPath ?? this.plugin.settings.transportLogPath)
          .onChange((value) => {
            // Do not normalize on every keystroke: `folder/` would become
            // `folder.md` before the user can finish typing.
            this.draftLogPath = value;
          });
        text.inputEl.addEventListener("blur", () => {
          this.commitLogPath(text);
        });

        this.folderSuggest?.close();
        this.folderSuggest = new FolderSuggest(
          this.app,
          text.inputEl,
          (folder) => {
            this.draftLogPath = folderSelectionPath(
              folder.path,
              this.draftLogPath,
              this.plugin.settings.transportLogPath,
            );
            text.setValue(this.draftLogPath);
            this.commitLogPath(text);
          },
        );
      });

    new Setting(containerEl)
      .setName("Open transport view on startup")
      .setDesc(
        "Opens a sidebar view that Relay can drive. Closing it stops live updates until it is reopened.",
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.openTransportOnStart)
          .onChange((value) => {
            this.plugin.settings.openTransportOnStart = value;
            void this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Show status bar")
      .setDesc("Shows the transport state in the status bar.")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.showStatusBar)
          .onChange((value) => {
            this.plugin.settings.showStatusBar = value;
            void this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Check setup")
      .setDesc(
        "Checks that Relay is available, the log file exists, the transport view is loaded, and whether Relay's saved settings list the log folder as shared. Relay's public API cannot confirm attachment; the satellite button stays the final check.",
      )
      .addButton((button) =>
        button.setButtonText("Check setup").onClick(async () => {
          await this.plugin.showSetupCheck();
        }),
      );

    new Setting(containerEl).setName("Encryption").setHeading();
    containerEl.createEl("p", {
      cls: "setting-item-description",
      text: "Optional. With a passphrase, each new log line is encrypted with AES-256-GCM before it is written. All devices that share the log must use the same passphrase. Older lines keep their old format until the log is cleared; clearing rewrites them with the current passphrase. If the passphrase is missing or wrong, encrypted lines are counted as locked and clearing or restoring is refused so the log is not overwritten with an empty snapshot. The passphrase is stored in this plugin's local settings file.",
    });
    new Setting(containerEl)
      .setName("Log passphrase")
      .setDesc(
        "Leave empty for plaintext lines. Press outside the field or close settings to apply. After a change, clear the log to re-encrypt existing lines, and use the same passphrase on every device.",
      )
      .addText((text) => {
        text
          .setPlaceholder("no passphrase (plaintext log)")
          .setValue(this.draftPassphrase ?? this.plugin.settings.logPassphrase);
        text.inputEl.type = "password";
        text.onChange((value) => {
          this.draftPassphrase = value;
        });
        text.inputEl.addEventListener("blur", () => {
          this.commitPassphrase(text);
        });
      });

    new Setting(containerEl).setName("Multi-device clearing").setHeading();
    containerEl.createEl("p", {
      cls: "setting-item-description",
      text: "When the protocol is on, a clear asks every known device to publish its history first, waits for acknowledgements, and rewrites the log with a new epoch entry. A device that stays silent blocks an automatic clear; a manual clear can list it as skipped after a confirmation. A paused protocol cannot check other devices: automatic clear is blocked and a manual clear behaves like an old local clear.",
    });
    new Setting(containerEl)
      .setName("Multi-device clear protocol")
      .setDesc(
        "On by default. Turn it off only to temporarily stop announcements and acknowledgements; other devices may then refuse to clear until they clear anyway or forget this device.",
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.multiDeviceProtocol)
          .onChange((value) => {
            this.plugin.settings.multiDeviceProtocol = value;
            void this.plugin.saveSettings();
            this.display();
          }),
      );
    const statuses = this.plugin.protocolDeviceStatuses();
    const selfId = this.plugin.settings.deviceId;
    const devicesEl = containerEl.createDiv({ cls: "synqra-relay-devices" });
    if (statuses.length === 0) {
      devicesEl.createEl("p", {
        cls: "setting-item-description",
        text: "No devices announced yet. Open the transport view on each device; this device announces itself when the log loads.",
      });
    } else {
      for (const status of statuses) {
        const isSelf = status.deviceId === selfId;
        const row = new Setting(devicesEl)
          .setName(
            `${isSelf ? "This device" : "Device"} ${status.deviceId.slice(0, 8)}`,
          )
          .setDesc(
            `Last epoch ${status.lastEpoch > 0 ? status.lastEpoch : "none"}${
              status.lastSeen !== null
                ? `, last seen ${new Date(status.lastSeen).toLocaleString()}`
                : ""
            }`,
          );
        if (!isSelf) {
          row.addButton((button) =>
            button.setButtonText("Forget").onClick(() => {
              new ConfirmModal(this.app, {
                title: "Forget this device?",
                body: `Device ${status.deviceId.slice(0, 8)} is removed from the roster for every device. If it is offline with unsent edits, those edits can be lost on the next clear. It can join again with a new hello when it opens the log.`,
                confirmText: "Forget device",
                onConfirm: () => {
                  this.plugin.forgetProtocolDevice(status.deviceId);
                  this.display();
                },
              }).open();
            }),
          );
        }
      }
    }

    new Setting(containerEl).setName("Log size").setHeading();
    containerEl.createEl("p", {
      cls: "setting-item-description",
      text: "Every change appends a line. Compaction replaces that history with one full drawing state per document, so the file stays small without dropping the current scene. With the multi-device protocol on, a clear first asks every known device to publish its history and acknowledge; a silent device blocks automatic clear, and a manual override records it as skipped. Devices that never opened the log, run an older build or paused the protocol are invisible. Every clear writes and reads back a local backup first, verifies the new log against the live drawings, and rolls back if the rewrite does not verify.",
    });

    new Setting(containerEl)
      .setName("Clear log when no drawing is open")
      .setDesc(
        "Off by default. When enabled, it runs a few seconds after the last Excalidraw pane on this device closes, but only after a drawing has been opened in this session. With the multi-device protocol on it also needs an ack from every known device and never overrides a refusal or a rollback warning. A verified local backup is written first; a closed or loading view and unconfirmed lines are skipped.",
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.clearLogWhenIdle)
          .onChange((value) => {
            if (!value) {
              this.plugin.settings.clearLogWhenIdle = false;
              void this.plugin.saveSettings();
              return;
            }
            // Keep the switch off until the consequence is acknowledged.
            toggle.setValue(false);
            new ConfirmModal(this.app, {
              title: "Enable automatic log clearing?",
              body: "This rewrites the shared transport log a few seconds after the last local drawing closes. With the multi-device protocol on, a clear waits for every known device to acknowledge and a silent device blocks it. A device that never opened the log, runs an older build or paused the protocol is still invisible. A verified local backup is written before every clear and Settings > Restore from backup can merge it back. Enable it only when other clients are idle.",
              confirmText: "Enable auto-clear",
              onConfirm: () => {
                toggle.setValue(true);
                this.plugin.settings.clearLogWhenIdle = true;
                void this.plugin.saveSettings();
              },
            }).open();
          }),
      );

    new Setting(containerEl)
      .setName("Clear transport log now")
      .setDesc(
        "Runs a clear immediately, after writing and verifying a local backup of the current log. With the multi-device protocol on it first waits for every known device to acknowledge and can refuse; the drawing files are not changed and the current scenes stay in the log as full-state lines.",
      )
      .addButton((button) =>
        button
          .setButtonText("Clear log")
          .setWarning()
          .onClick(async () => {
            await this.plugin.clearTransportLog(true);
          }),
      );

    new Setting(containerEl).setName("Backups").setHeading();
    containerEl.createEl("p", {
      cls: "setting-item-description",
      text: `Local copies of the whole transport log, written before every clear or restore and verified by reading them back. They stay in this plugin's configuration folder (${backupDirectory(this.app.vault.configDir)}), which normally sits outside the folders Relay shares; Relay's API cannot confirm which folders those are, so keep this folder unshared. Removing the plugin removes them. The newest ${BACKUP_LIMIT} per log are kept. A restore merges only the records the current log is missing; it never replaces the current log or another device's newer records.`,
    });

    new Setting(containerEl)
      .setName("Restore from backup")
      .setDesc(
        "Choose a local backup; its missing records are appended to the open log and applied to the drawings. A pre-restore backup is written first.",
      )
      .addButton((button) =>
        button.setButtonText("Choose backup...").onClick(async () => {
          await this.plugin.restoreTransportLog();
        }),
      );

    new Setting(containerEl)
      .setName("Transport view")
      .setDesc("Open it now. It is safe to leave it in the sidebar.")
      .addButton((button) =>
        button
          .setButtonText("Open transport view")
          .setCta()
          .onClick(async () => {
            await this.plugin.openTransport();
          }),
      );

    new Setting(containerEl).setName("Limits").setHeading();
    containerEl.createEl("p", {
      cls: "setting-item-description",
      text: "This is a fork of Synqra 0.1.7's Excalidraw engine, not of its note collaboration. Notes stay with Relay's own text views. Live cursors are not available because Relay's public API exposes no awareness channel. The live two-client path has not been observed; run the README checklist on two devices before relying on it.",
    });
  }

  override hide(): void {
    this.commitLogPath();
    this.commitPassphrase();
    this.folderSuggest?.close();
    this.folderSuggest = null;
    super.hide();
  }

  private commitPassphrase(input?: PathInput): void {
    const draft = this.draftPassphrase;
    if (draft === null) return;
    this.draftPassphrase = null;
    input?.setValue(draft);
    void this.plugin.setLogPassphrase(draft).catch((error: unknown) => {
      console.error("Synqra Relay: changing the log passphrase failed", error);
    });
  }

  private commitLogPath(input?: PathInput): void {
    const draft = this.draftLogPath;
    if (draft === null) return;
    this.draftLogPath = null;
    const next = normalizeLogPath(draft);
    // Show the normalized target immediately; the queued save must not make
    // the field look like it reverted to the old path.
    input?.setValue(next);
    // Always queue, even when this equals the stored value: an earlier change
    // may still be in flight, and this edit must run after it.
    const request = ++this.pathRequest;
    void this.plugin
      .changeTransportLogPath(next)
      .then((result) => {
        if (request !== this.pathRequest) return;
        // Adoption can change the stored path; show what is actually stored.
        input?.setValue(this.plugin.settings.transportLogPath);
        if (result === "switched") {
          new Notice(
            "Synqra Relay: log path switched in the open transport view.",
          );
        } else if (result === "no-view") {
          new Notice(
            "Synqra Relay: log path saved. Open the transport view to use it.",
          );
        }
      })
      .catch((error: unknown) => {
        if (request !== this.pathRequest) return;
        input?.setValue(this.plugin.settings.transportLogPath);
        console.error("Synqra Relay: changing the log path failed", error);
      });
  }
}
