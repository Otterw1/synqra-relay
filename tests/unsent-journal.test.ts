import { describe, expect, test } from "bun:test";
import {
  FileJournalStorage,
  JOURNAL_LIMIT,
  JOURNAL_VERSION,
  addJournalEntries,
  decodeJournalUpdate,
  encodeJournalUpdate,
  parseJournal,
  removeJournalKeys,
  serializeJournal,
  type JournalAdapter,
  type JournalEntry,
} from "../src/relay/UnsentJournal";

function entry(key: string, docId = "One.excalidraw.md"): JournalEntry {
  return {
    docId,
    key,
    update: encodeJournalUpdate(new TextEncoder().encode(`update-${key}`)),
  };
}

class FakeAdapter implements JournalAdapter {
  readonly files = new Map<string, string>();
  readonly createdFolders: string[] = [];
  mkdirError: Error | null = null;
  readError: Error | null = null;
  writeError: Error | null = null;

  async exists(path: string): Promise<boolean> {
    return this.files.has(path) || this.createdFolders.includes(path);
  }

  async read(path: string): Promise<string> {
    if (this.readError) throw this.readError;
    const value = this.files.get(path);
    if (value === undefined) throw new Error("missing");
    return value;
  }

  async write(path: string, data: string): Promise<void> {
    if (this.writeError) throw this.writeError;
    this.files.set(path, data);
  }

  async remove(path: string): Promise<void> {
    this.files.delete(path);
  }

  async mkdir(path: string): Promise<void> {
    if (this.mkdirError) throw this.mkdirError;
    this.createdFolders.push(path);
  }
}

describe("journal encoding", () => {
  test("round-trips a Yjs update through standard base64", () => {
    const update = Uint8Array.from([0, 1, 2, 253, 254, 255]);
    const encoded = encodeJournalUpdate(update);
    expect(decodeJournalUpdate(encoded)).toEqual(update);
  });

  test("rejects empty and non-base64 values", () => {
    expect(decodeJournalUpdate("")).toBeNull();
    expect(decodeJournalUpdate("not base64!")).toBeNull();
    expect(decodeJournalUpdate("abc")).toBeNull();
    expect(decodeJournalUpdate("a===")).toBeNull();
  });
});

describe("parseJournal and serializeJournal", () => {
  test("round-trips entries with a version marker", () => {
    const entries = [entry("one"), entry("two", "Two.excalidraw.md")];
    const text = serializeJournal(entries);
    expect(text).toContain(`"version": ${JOURNAL_VERSION}`);
    expect(text).toContain("\n");
    expect(parseJournal(text)).toEqual(entries);
  });

  test("returns an empty list for bad JSON or a wrong shape", () => {
    expect(parseJournal("not json")).toEqual([]);
    expect(parseJournal("[]")).toEqual([]);
    expect(parseJournal("null")).toEqual([]);
    expect(parseJournal(JSON.stringify({ version: 99, entries: [] }))).toEqual(
      [],
    );
    expect(parseJournal(JSON.stringify({ version: JOURNAL_VERSION }))).toEqual(
      [],
    );
  });

  test("skips invalid entries and duplicate keys", () => {
    const good = entry("good");
    const text = JSON.stringify({
      version: JOURNAL_VERSION,
      entries: [
        good,
        { docId: "", key: "empty-doc", update: good.update },
        { docId: "Doc.md", key: "", update: good.update },
        { docId: "Doc.md", key: "bad-update", update: "not base64!" },
        { docId: "Doc.md", key: "empty-update", update: "" },
        "not an object",
        { ...good },
        entry("second"),
      ],
    });
    expect(parseJournal(text)).toEqual([good, entry("second")]);
  });
});

describe("journal list edits", () => {
  test("adds entries without mutating the input and drops duplicate keys", () => {
    const existing = [entry("a"), entry("b")];
    const added = addJournalEntries(existing, [entry("b"), entry("c")]);
    expect(added.map((item) => item.key)).toEqual(["a", "b", "c"]);
    expect(existing.map((item) => item.key)).toEqual(["a", "b"]);
  });

  test("deduplicates existing entries too", () => {
    const added = addJournalEntries([entry("a"), entry("a")], [entry("b")]);
    expect(added.map((item) => item.key)).toEqual(["a", "b"]);
  });

  test("caps the list and drops the oldest entries", () => {
    const full: JournalEntry[] = [];
    for (let index = 0; index < JOURNAL_LIMIT; index += 1) {
      full.push(entry(`k${index}`));
    }
    const added = addJournalEntries(full, [entry("new-1"), entry("new-2")]);
    expect(added).toHaveLength(JOURNAL_LIMIT);
    expect(added[0]?.key).toBe("k2");
    expect(added[added.length - 1]?.key).toBe("new-2");
  });

  test("removes confirmed keys", () => {
    const entries = [entry("a"), entry("b"), entry("c")];
    expect(
      removeJournalKeys(entries, new Set(["a", "c"])).map((item) => item.key),
    ).toEqual(["b"]);
    expect(removeJournalKeys(entries, new Set())).toHaveLength(3);
  });
});

describe("FileJournalStorage", () => {
  const path = ".obsidian/plugins/synqra-relay/unsent/log-journal.json";

  test("reads null when the file is missing", async () => {
    const storage = new FileJournalStorage(new FakeAdapter(), path);
    expect(await storage.read()).toBeNull();
  });

  test("writes, reads back, and removes the journal", async () => {
    const adapter = new FakeAdapter();
    const storage = new FileJournalStorage(adapter, path);

    await storage.write('{"version":1,"entries":[]}');
    expect(adapter.createdFolders).toEqual([
      ".obsidian/plugins/synqra-relay/unsent",
    ]);
    expect(await storage.read()).toBe('{"version":1,"entries":[]}');

    await storage.remove();
    expect(await storage.read()).toBeNull();
    await storage.remove();
  });

  test("reads null when the stored text cannot be read", async () => {
    const adapter = new FakeAdapter();
    adapter.files.set(path, "content");
    adapter.readError = new Error("permission denied");
    const storage = new FileJournalStorage(adapter, path);
    expect(await storage.read()).toBeNull();
  });

  test("tolerates a mkdir error but still writes to an existing folder", async () => {
    const adapter = new FakeAdapter();
    adapter.mkdirError = new Error("already exists");
    const storage = new FileJournalStorage(adapter, path);
    await storage.write("journal");
    expect(adapter.files.get(path)).toBe("journal");
  });

  test("lets a write failure reach the caller", async () => {
    const adapter = new FakeAdapter();
    adapter.writeError = new Error("disk full");
    const storage = new FileJournalStorage(adapter, path);
    await expect(storage.write("journal")).rejects.toThrow("disk full");
  });

  test("works for a file in the vault root without mkdir", async () => {
    const adapter = new FakeAdapter();
    const storage = new FileJournalStorage(adapter, "journal.json");
    await storage.write("root");
    expect(adapter.createdFolders).toEqual([]);
    expect(await storage.read()).toBe("root");
  });
});
