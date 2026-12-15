import { TextFileView, type TFile, type WorkspaceLeaf } from "obsidian";
import { LOG_HEADER } from "./RelayLogCodec";
import type { RelayTransport, TransportSink } from "./RelayTransport";

export const RELAY_TRANSPORT_VIEW_TYPE = "synqra-relay-transport";

/**
 * A text view whose content is the transport log.
 *
 * Relay patches this instance's `requestSave` and `setViewData` once the view
 * type is registered and the file sits in a shared folder. Local appends call
 * `requestSave`; Relay turns the diff into a CRDT change. Remote changes arrive
 * through `setViewData`, where the parser applies them to the Yjs documents.
 *
 * The view deliberately has no editor: the log is machine data, and letting a
 * human type into it would only add unparseable lines.
 */
export class RelayLogView extends TextFileView implements TransportSink {
  private statusEl: HTMLElement | null = null;
  /** Path whose content `data` holds; null before load or after `clear`. */
  private loadedPath: string | null = null;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly transport: RelayTransport,
    private readonly onLoaded?: () => void,
  ) {
    super(leaf);
  }

  override getViewType(): string {
    return RELAY_TRANSPORT_VIEW_TYPE;
  }

  override getDisplayText(): string {
    return "Synqra Relay transport";
  }

  override getIcon(): string {
    return "git-merge";
  }

  override canAcceptExtension(extension: string): boolean {
    return extension === "md";
  }

  override async onOpen(): Promise<void> {
    this.contentEl.empty();
    this.contentEl.addClass("synqra-relay-transport");
    this.contentEl.createEl("h3", { text: "Synqra Relay transport" });
    this.statusEl = this.contentEl.createDiv({
      cls: "synqra-relay-transport-status",
    });
    this.contentEl.createEl("p", {
      cls: "synqra-relay-transport-warning",
      text: "Do not edit this note. It carries base64 Yjs updates between Synqra Relay clients. Keep it inside a folder Relay shares.",
    });
    if (this.file) this.transport.setSource(this.file.path);
    this.transport.setSink(this);
    if (this.loadedPath !== null && this.loadedPath === this.file?.path) {
      // onLoadFile ran before onOpen. The data was loaded while this view was
      // not yet the sink, so replay it now that the source is set. A reused
      // view whose file changed must not replay the old file's data.
      this.transport.ingest(this.data, true);
      this.transport.sinkReady(this);
    }
    this.render();
  }

  override async onLoadFile(file: TFile): Promise<void> {
    this.transport.setSource(file.path);
    await super.onLoadFile(file);
    this.loadedPath = file.path;
    this.transport.sinkReady(this);
    this.render();
    this.onLoaded?.();
  }

  override async onUnloadFile(file: TFile): Promise<void> {
    // The base class saves while it unloads; keep `loadedPath` until it has.
    await super.onUnloadFile(file);
    this.loadedPath = null;
  }

  override async onClose(): Promise<void> {
    if (this.file) {
      try {
        // TextFileView.requestSave is debounced by two seconds; closing the
        // view must not drop the last lines. Save before `loadedPath` drops.
        await this.save(false);
      } catch (error) {
        console.error("Synqra Relay: saving the transport log failed", error);
      }
    }
    this.loadedPath = null;
    this.transport.clearSink(this);
    this.contentEl.empty();
    this.statusEl = null;
    await super.onClose();
  }

  override getViewData(): string {
    return this.data;
  }

  /**
   * Never save unless `data` is known to belong to the current file. Obsidian
   * can save a newly created view before `onLoadFile` fills `data`, and it can
   * save after `clear()` (a file switch) before the new data arrives. Either
   * write would replace a full log with an empty file, which is the log
   * appearing to regenerate on reload.
   */
  override async save(clear?: boolean): Promise<void> {
    if (this.loadedPath === null || this.loadedPath !== this.file?.path) {
      return;
    }
    await super.save(clear);
  }

  override setViewData(data: string, clear: boolean): void {
    this.data = data;
    if (this.transport.isSink(this)) this.transport.ingest(data, clear);
    this.render();
  }

  override clear(): void {
    this.data = "";
    this.loadedPath = null;
    this.render();
  }

  isOpen(): boolean {
    return this.contentEl.isConnected;
  }

  text(): string {
    return this.data;
  }

  append(line: string): void {
    if (this.data.length === 0) {
      this.data = `${LOG_HEADER}\n`;
    } else if (!this.data.endsWith("\n")) {
      this.data += "\n";
    }
    this.data += `${line}\n`;
    this.requestSave();
    this.render();
  }

  replace(text: string): boolean {
    if (this.loadedPath === null || this.loadedPath !== this.file?.path) {
      return false;
    }
    this.data = text;
    this.requestSave();
    this.render();
    return true;
  }

  private render(): void {
    if (!this.statusEl) return;
    const stats = this.transport.stats();
    this.statusEl.setText(
      [
        `Log loaded: ${stats.loaded ? "yes" : "no"}`,
        `Data lines: ${stats.lines}`,
        `Drawings: ${stats.docs}`,
        `Applied updates: ${stats.applied}`,
        `Unreadable lines: ${stats.skipped}`,
        `Retried lines: ${stats.retries}`,
        `Dropped lines: ${stats.dropped}`,
        `Repaired lines: ${stats.repaired}`,
        `Stuck repairs: ${stats.stuckRepairs}`,
        `Pending: ${stats.pending}`,
        ...((stats.locked ?? 0) > 0
          ? [`Locked lines: ${stats.locked} (set the same passphrase)`]
          : []),
        ...(stats.frozen ? ["Frozen for a pending clear"] : []),
      ].join("\n"),
    );
  }
}
