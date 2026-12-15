import type { App } from "obsidian";
import type { ExcalidrawElementStub } from "./Reconcile";

export interface ExcalidrawAppState {
  editingElement?: { id?: string } | null;
  draggingElement?: { id?: string } | null;
  resizingElement?: { id?: string } | null;
  newElement?: ExcalidrawElementStub | null;
}

export interface ExcalidrawUpdateScene {
  elements?: ExcalidrawElementStub[];
  commitToHistory?: boolean;
}

export interface ExcalidrawApi {
  getSceneElementsIncludingDeleted?: () => ExcalidrawElementStub[];
  getSceneElements?: () => ExcalidrawElementStub[];
  getAppState?: () => ExcalidrawAppState;
  updateScene: (scene: ExcalidrawUpdateScene) => void;
}

export interface ExcalidrawViewLike {
  getViewType?: () => string;
  getIcon?: () => string;
  excalidrawAPI?: ExcalidrawApi;
  file?: { path?: string } | null;
  contentEl?: HTMLElement;
  save?: (
    preventReload?: boolean,
    forcePersistence?: boolean,
    ignoreEditingSelf?: boolean,
  ) => unknown;
}

export interface FoundExcalidrawView {
  view: ExcalidrawViewLike;
  api: ExcalidrawApi;
  path: string;
}

export function isExcalidrawPath(path: string): boolean {
  const lower = path.toLowerCase();
  return lower.endsWith(".excalidraw") || lower.endsWith(".excalidraw.md");
}

/**
 * Find every open Excalidraw view for `path`, with the active leaf first.
 * Several panes can show the same drawing; all of them must receive remote
 * scenes, while local changes still come from one primary pane.
 */
export function findExcalidrawViews(
  app: App,
  path: string,
): FoundExcalidrawView[] {
  const activeLeaf = app.workspace.activeLeaf;
  const active: FoundExcalidrawView[] = [];
  const others: FoundExcalidrawView[] = [];

  app.workspace.iterateAllLeaves((leaf) => {
    const view = leaf.view as unknown as ExcalidrawViewLike;
    if (view.getViewType?.() !== "excalidraw") return;
    if (view.file?.path !== path) return;
    const api = view.excalidrawAPI;
    if (!api) return;

    const found: FoundExcalidrawView = { view, api, path };
    if (leaf === activeLeaf) {
      active.push(found);
    } else {
      others.push(found);
    }
  });

  return [...active, ...others];
}

/**
 * Find the primary Excalidraw view for `path`, preferring the active leaf when
 * the drawing is open in more than one pane. Kept for callers that only need
 * one view; the binding uses `findExcalidrawViews` to drive every pane.
 */
export function findExcalidrawView(
  app: App,
  path: string,
): FoundExcalidrawView | null {
  return findExcalidrawViews(app, path)[0] ?? null;
}

/**
 * Number of open Excalidraw panes, whether or not they have an API yet. Used
 * to keep automatic log compaction away while somebody is drawing.
 */
export function countExcalidrawViews(app: App): number {
  let count = 0;
  app.workspace.iterateAllLeaves((leaf) => {
    const view = leaf.view as unknown as ExcalidrawViewLike;
    if (view.getViewType?.() === "excalidraw") count += 1;
  });
  return count;
}

export function sceneElements(
  api: ExcalidrawApi,
): ExcalidrawElementStub[] {
  return (
    api.getSceneElementsIncludingDeleted?.() ??
    api.getSceneElements?.() ??
    []
  ).slice();
}
