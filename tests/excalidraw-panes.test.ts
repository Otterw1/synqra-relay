import { afterAll, describe, expect, test } from "bun:test";
import type { App, TFile } from "obsidian";
import { findExcalidrawViews } from "../src/excalidraw/ExcalidrawApi";
import {
  elementMap,
  FakeLogger,
  FakeTransport,
  FakeView,
  installFakeWindow,
  loadBindingModule,
  rectangle,
  restoreFakeWindow,
} from "./harness/fakeObsidian";

// Must run after the harness registered its fake "obsidian" module.
const { ExcalidrawBinding } = await loadBindingModule();

const PATH = "Drawings/Shared.excalidraw.md";
const OTHER = "Drawings/Other.excalidraw.md";

function fileAt(path: string): TFile {
  return { path } as unknown as TFile;
}

/** A workspace with stable leaf objects so `activeLeaf` can match one pane. */
class PaneApp {
  leaves: { view: FakeView }[];
  readonly workspace: {
    activeLeaf: { view: FakeView } | null;
    iterateAllLeaves: (callback: (leaf: unknown) => void) => void;
  };

  constructor(views: FakeView[], active: FakeView | null = views[0] ?? null) {
    this.leaves = views.map((view) => ({ view }));
    const activeLeaf = active
      ? (this.leaves.find((leaf) => leaf.view === active) ?? null)
      : null;
    this.workspace = {
      activeLeaf,
      iterateAllLeaves: (callback) => {
        for (const leaf of this.leaves) callback(leaf);
      },
    };
  }

  setActive(view: FakeView | null): void {
    this.workspace.activeLeaf = view
      ? (this.leaves.find((leaf) => leaf.view === view) ?? null)
      : null;
  }

  asApp(): App {
    return this as unknown as App;
  }
}

function setup() {
  const fakeWindow = installFakeWindow();
  const active = new FakeView(PATH);
  const other = new FakeView(PATH);
  // Deliberately list the inactive pane first; the active pane must still lead.
  const app = new PaneApp([other, active], active);
  const transport = new FakeTransport();
  const map = elementMap(transport.getDoc(PATH).doc);
  const binding = new ExcalidrawBinding(
    app.asApp(),
    transport.asTransport(),
    new FakeLogger().asLogger(),
  );
  return { fakeWindow, active, other, app, transport, map, binding };
}

async function activated() {
  const context = setup();
  expect(await context.binding.activateForFile(fileAt(PATH))).toBe(true);
  return context;
}

afterAll(() => {
  restoreFakeWindow();
});

describe("multi-pane discovery", () => {
  test("lists every pane of the drawing with the active pane first", () => {
    const { active, other, app } = setup();

    const found = findExcalidrawViews(app.asApp(), PATH);

    expect(found).toHaveLength(2);
    expect((found[0]?.view as unknown) === active).toBe(true);
    expect((found[1]?.view as unknown) === other).toBe(true);
  });
});

describe("multi-pane binding", () => {
  test("one remote change reaches every open pane once", async () => {
    const { active, other, map } = await activated();

    map.set("remote", JSON.stringify(rectangle("remote")));
    await Promise.resolve();

    for (const view of [active, other]) {
      expect(view.api.scenes).toHaveLength(1);
      expect(view.api.elements.map((element) => element.id)).toContain(
        "remote",
      );
    }
  });

  test("only the primary pane broadcasts local changes", async () => {
    const { active, other, map, fakeWindow } = await activated();

    active.api.elements = [rectangle("local", 1)];
    other.api.elements = [rectangle("stale", 1)];
    fakeWindow.tick(40);

    expect(map.get("local")).toBeDefined();
    expect(map.has("stale")).toBe(false);
    expect(map.size).toBe(1);
  });

  test("a pointer press in a secondary pane holds a remote change until pointer-up", async () => {
    const { active, other, map, fakeWindow, transport } = await activated();
    fakeWindow.tick(700);

    const flushesBefore = transport.flushCalls;
    other.contentEl.dispatch("pointerdown");
    map.set("stroke", JSON.stringify(rectangle("stroke")));
    await Promise.resolve();
    expect(active.api.scenes).toHaveLength(0);
    expect(other.api.scenes).toHaveLength(0);

    fakeWindow.dispatch("pointerup");

    expect(active.api.scenes).toHaveLength(1);
    expect(other.api.scenes).toHaveLength(1);
    expect(transport.flushCalls).toBe(flushesBefore + 1);
    for (const view of [active, other]) {
      expect(view.api.elements.map((element) => element.id)).toContain(
        "stroke",
      );
    }
  });

  test("a remote update protects the element being edited in a secondary pane", async () => {
    const { active, other, map } = await activated();
    other.api.elements = [rectangle("edited", 1)];
    other.api.appState = { editingElement: { id: "edited" } };

    map.set("edited", JSON.stringify(rectangle("edited", 5)));
    await Promise.resolve();

    expect(
      active.api.elements.find((element) => element.id === "edited")?.version,
    ).toBe(5);
    expect(
      other.api.elements.find((element) => element.id === "edited")?.version,
    ).toBe(1);
  });

  test("closing the active pane keeps the other pane updated", async () => {
    const { active, other, app, map, binding } = await activated();

    active.contentEl.isConnected = false;
    app.leaves = app.leaves.filter((leaf) => leaf.view !== active);
    app.setActive(other);
    expect(await binding.activateForFile(fileAt(PATH))).toBe(true);

    map.set("after-close", JSON.stringify(rectangle("after-close")));
    await Promise.resolve();

    expect(other.api.elements.map((element) => element.id)).toContain(
      "after-close",
    );
    expect(active.api.scenes).toHaveLength(0);
  });

  test("closing a secondary pane keeps the primary pane updated", async () => {
    const { active, other, app, map, binding } = await activated();

    app.leaves = app.leaves.filter((leaf) => leaf.view !== other);
    expect(await binding.activateForFile(fileAt(PATH))).toBe(true);

    map.set("after-secondary-close", JSON.stringify(rectangle("closed")));
    await Promise.resolve();

    expect(active.api.elements.map((element) => element.id)).toContain(
      "closed",
    );
    expect(other.api.scenes).toHaveLength(0);
  });

  test("switching the active pane rebinds local sync without dropping the other", async () => {
    const { active, other, app, map, fakeWindow, binding } = await activated();
    app.setActive(other);
    expect(await binding.activateForFile(fileAt(PATH))).toBe(true);

    other.api.elements = [rectangle("from-secondary", 1)];
    active.api.elements = [];
    fakeWindow.tick(40);

    expect(map.get("from-secondary")).toBeDefined();

    map.set("remote", JSON.stringify(rectangle("remote")));
    await Promise.resolve();
    for (const view of [active, other]) {
      expect(view.api.elements.map((element) => element.id)).toContain(
        "remote",
      );
    }
  });

  test("rebinding to another drawing detaches and saves the old panes", async () => {
    const { active, other, app, transport, map, binding } = await activated();

    const fresh = new FakeView(OTHER);
    app.leaves = [{ view: fresh }];
    app.setActive(fresh);
    expect(await binding.activateForFile(fileAt(OTHER))).toBe(true);

    expect(active.saveCalls).toBe(1);
    expect(other.saveCalls).toBe(1);
    expect(active.contentEl.listenerCount("pointerdown")).toBe(0);
    expect(other.contentEl.listenerCount("pointerdown")).toBe(0);

    map.set("old-late", JSON.stringify(rectangle("old-late")));
    await Promise.resolve();
    expect(active.api.scenes).toHaveLength(0);
    expect(other.api.scenes).toHaveLength(0);

    const otherMap = elementMap(transport.getDoc(OTHER).doc);
    otherMap.set("new", JSON.stringify(rectangle("new")));
    await Promise.resolve();
    expect(fresh.api.elements.map((element) => element.id)).toContain("new");
  });
});
