import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import { acknowledgeProposals } from "../src/relay/FencedPeer";
import {
  encodeJournalUpdate,
  type JournalEntry,
} from "../src/relay/UnsentJournal";
import {
  encodeLine,
  encodeUpdate,
  parseLog,
} from "../src/relay/RelayLogCodec";
import { RelayTransport } from "../src/relay/RelayTransport";
import { MemorySink, waitFor } from "./harness/twoClients";

const DRAWING = "Board.excalidraw.md";

function connected(): { transport: RelayTransport; sink: MemorySink } {
  const transport = new RelayTransport(0, 5);
  const sink = new MemorySink();
  transport.setSink(sink);
  transport.ingest("", true);
  transport.sinkReady(sink);
  return { transport, sink };
}

function lineCount(text: string): number {
  return parseLog(text).records.length;
}

describe("freeze", () => {
  test("holds data appends and retries but lets control entries through", () => {
    const { transport, sink } = connected();
    transport.getDoc(DRAWING).text.insert(0, "first");
    transport.flushNow();
    const before = lineCount(sink.content);

    transport.setFrozen(performance.now() + 10_000, 0);
    expect(transport.isFrozen()).toBe(true);
    transport.getDoc(DRAWING).text.insert(5, " held");
    transport.flushNow();
    expect(lineCount(sink.content)).toBe(before);
    expect(transport.stats().pending).toBeGreaterThan(0);
    expect(transport.hasDataInFlight()).toBe(true);

    // Control entries are exempt from the freeze.
    transport.appendControl({
      k: "h",
      v: 2,
      d: "dev-a",
      s: "s-a",
      t: 1,
    });
    expect(lineCount(sink.content)).toBe(before + 1);

    // A forced repair must not publish data while frozen.
    const repaired = transport.repair({ force: true });
    expect(repaired.deferred).toBeGreaterThan(0);
    expect(lineCount(sink.content)).toBe(before + 1);

    transport.setFrozen(null);
    expect(transport.isFrozen()).toBe(false);
    expect(lineCount(sink.content)).toBe(before + 2);
    expect(transport.getDoc(DRAWING).text.toString()).toBe("first held");
    expect(parseLog(sink.content).records.some((record) => record.docId === DRAWING)).toBe(true);
  });

  test("a peer freeze ends when a newer epoch entry arrives", async () => {
    const { transport, sink } = connected();
    transport.getDoc(DRAWING).text.insert(0, "base");
    transport.flushNow();
    transport.setFrozen(performance.now() + 10_000, 0);
    transport.getDoc(DRAWING).text.insert(4, " late");
    transport.flushNow();
    const frozenLines = lineCount(sink.content);

    const source = connected();
    source.transport.appendControl({
      k: "e",
      v: 2,
      e: 1,
      p: 0,
      n: "epoch-1",
      d: "dev-b",
      r: ["dev-a", "dev-b"],
      c: [],
      o: [],
      t: 1,
    });
    transport.ingest(source.sink.content, false);
    await waitFor(() => !transport.isFrozen() && lineCount(sink.content) > frozenLines);
    expect(transport.getDoc(DRAWING).text.toString()).toBe("base late");
  });

  test("a pending update waits for the thaw and then drains once", () => {
    const { transport, sink } = connected();
    transport.setFrozen(performance.now() + 10_000, 0);
    transport.getDoc(DRAWING).text.insert(0, "pending");
    transport.flushNow();
    expect(transport.stats().pending).toBe(1);
    expect(lineCount(sink.content)).toBe(0);
    transport.setFrozen(null);
    expect(transport.stats().pending).toBe(0);
    expect(lineCount(sink.content)).toBe(1);
  });
});

describe("control document and reports", () => {
  test("the control document is excluded from Drawings but kept in snapshots", async () => {
    const { transport, sink } = connected();
    transport.getDoc(DRAWING).text.insert(0, "scene");
    transport.flushNow();
    transport.appendControl({
      k: "h",
      v: 2,
      d: "dev-a",
      s: "s-a",
      t: 1,
    });
    await waitFor(() => !transport.hasDataInFlight());
    expect(transport.stats().docs).toBe(1);
    expect(transport.documentStates().map((state) => state.docId)).toContain(
      "\u0000synqra-relay/control",
    );

    const outcome = await transport.compact({
      prepareControl: (log) => {
        log.push([
          {
            k: "h",
            v: 2,
            d: "dev-b",
            s: "s-b",
            t: 2,
          },
        ]);
      },
    });
    expect(outcome).toBe("compacted");
    const records = parseLog(sink.content).records;
    expect(records.map((record) => record.docId)).toContain(
      "\u0000synqra-relay/control",
    );
    expect(records.map((record) => record.docId)).toContain(DRAWING);
    expect(transport.stats().docs).toBe(1);
  });

  test("documentReports lists drawing records, size and unsent state", () => {
    const { transport, sink } = connected();
    transport.getDoc(DRAWING).text.insert(0, "scene");
    transport.flushNow();
    transport.appendControl({
      k: "h",
      v: 2,
      d: "dev-a",
      s: "s-a",
      t: 1,
    });
    const reports = transport.documentReports();
    expect(reports).toHaveLength(1);
    expect(reports[0]?.docId).toBe(DRAWING);
    expect(reports[0]?.records).toBe(1);
    expect(reports[0]?.bytes).toBeGreaterThan(0);
    expect(reports[0]?.unresolved).toBe(false);
    expect(reports[0]?.stuck).toBe(false);
    expect(sink.content).toContain("synqra-relay");
  });
});

describe("journal hooks and queued updates", () => {
  test("local updates, confirmations and compaction reach the hooks", async () => {
    const { transport, sink } = connected();
    const queued: { docId: string; key: string }[] = [];
    transport.onLocalQueued = (docId, key) => {
      queued.push({ docId, key });
    };
    const confirmed: string[] = [];
    transport.onRecordConfirmed = (keys) => {
      confirmed.push(...keys);
    };
    let compacted = 0;
    transport.onCompacted = () => {
      compacted += 1;
    };

    transport.getDoc(DRAWING).text.insert(0, "journaled");
    transport.flushNow();
    expect(queued).toHaveLength(1);
    expect(queued[0]?.docId).toBe(DRAWING);

    transport.ingest(sink.content, false);
    expect(confirmed).toContain(queued[0]?.key ?? "");

    expect(await transport.compact()).toBe("compacted");
    expect(compacted).toBe(1);
    expect(queued.every((entry) => entry.docId !== "\u0000synqra-relay/control")).toBe(true);
  });

  test("restoreQueuedUpdates applies a journaled update and publishes it again", () => {
    const source = new Y.Doc();
    source.getText("content").insert(0, "recovered");
    const update = Y.encodeStateAsUpdate(source);
    const key = encodeUpdate(update);
    const entry: JournalEntry = {
      docId: DRAWING,
      key,
      update: encodeJournalUpdate(update),
    };

    const { transport, sink } = connected();
    expect(transport.restoreQueuedUpdates([entry])).toBe(1);
    expect(transport.getDoc(DRAWING).text.toString()).toBe("recovered");
    transport.flushNow();
    expect(sink.content).toContain("synqra-relay:");
    const parsed = parseLog(sink.content);
    expect(parsed.records.map((record) => record.key)).toContain(key);
    expect(transport.hasSeenKey(key)).toBe(true);
  });

  test("a corrupt record does not confirm its journal entry", () => {
    const { transport, sink } = connected();
    const confirmed: string[] = [];
    transport.onRecordConfirmed = (keys) => {
      confirmed.push(...keys);
    };
    const corrupt = encodeLine(DRAWING, new Uint8Array([1, 2, 3]));
    sink.content = `${corrupt}\n`;
    transport.ingest(sink.content, true);
    expect(confirmed).toEqual([]);
    expect(transport.stats().skipped).toBe(1);
  });

  test("a proposal is refused with w when the peer holds unresolved state", () => {
    const { transport } = connected();
    const source = new Y.Doc();
    const updates: Uint8Array[] = [];
    source.on("update", (update: Uint8Array) => updates.push(update));
    source.getMap<string>("elements").set("a", "1");
    source.getMap<string>("elements").set("b", "2");
    // Apply the later record only: the document stays unresolved.
    transport.ingest(encodeLine(DRAWING, updates[1]!), false);
    expect(transport.documentStates().find((state) => state.docId === DRAWING)?.summary.unresolved).toBe(true);

    transport.appendControl({
      k: "p",
      v: 2,
      e: 0,
      n: "nonce-1",
      d: "dev-a",
      s: "s-a",
      l: 1000,
      t: 1,
    });
    const result = acknowledgeProposals(
      transport,
      { deviceId: "dev-b", sessionId: "s-b", freezeMs: 5000 },
      new Set<string>(),
      new Map<string, number>(),
      5000,
    );
    expect(result.refused).toEqual(["nonce-1"]);
    expect(transport.isFrozen()).toBe(false);
    const entries = transport.controlEntries() as Array<Record<string, unknown>>;
    const last = entries[entries.length - 1];
    expect(last?.k).toBe("a");
    expect(last?.w).toBe("unresolved");
    expect(last?.x).toBeUndefined();
  });
});
