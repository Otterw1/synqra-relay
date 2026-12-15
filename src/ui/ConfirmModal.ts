import { Modal, Setting, type App } from "obsidian";

export interface ConfirmOptions {
  title: string;
  body: string;
  confirmText: string;
  onConfirm: () => void;
  /** Called when the modal closes without a confirmation. */
  onCancel?: () => void;
}

/** A two-button confirmation for a setting with a consequence. */
export class ConfirmModal extends Modal {
  private decided = false;

  constructor(
    app: App,
    private readonly options: ConfirmOptions,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.titleEl.setText(this.options.title);
    this.contentEl.createEl("p", { text: this.options.body });
    new Setting(this.contentEl)
      .addButton((button) =>
        button.setButtonText("Cancel").onClick(() => {
          this.decided = true;
          this.options.onCancel?.();
          this.close();
        }),
      )
      .addButton((button) =>
        button
          .setButtonText(this.options.confirmText)
          .setWarning()
          .onClick(() => {
            this.decided = true;
            this.close();
            this.options.onConfirm();
          }),
      );
  }

  override onClose(): void {
    this.contentEl.empty();
    if (!this.decided) {
      this.decided = true;
      this.options.onCancel?.();
    }
  }
}
