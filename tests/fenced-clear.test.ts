import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import {
  summarizeDoc,
  summarizeUpdate,
  unsentSet,
} from "../src/relay/CompactionProtocol";
import { runFencedClear } from "../src/relay/FencedClear";
import {
  acksFor,
  ackUsable,
  baseAuditProblem,
  coverageProblem,
  currentEpoch,
  parseControlEntries,
  parseControlEntry,
  pruneControlEntries,
  rosterFromEntries,
  summaryToWire,
  type AckEntry,
  type ControlEntry,
  type EpochEntry,
  type HelloEntry,
  type ProposalEntry,
} from "../src/relay/ProtocolControl";
import { isControlDoc, parseLog } from "../src/relay/RelayLogCodec";
import {
  MemorySink,
  SimClient,
  SimNetwork,
  runClearWithPeers,
  waitFor,
} from "./harness/twoClients";

const VERSION = 2 as const;

function hello(device: string): HelloEntry {
  return { k: "h", v: VERSION, d: device, s: `s-${device}`, t: 1 };
}

function proposal(
  device: string,
  epoch: number,
  nonce: string,
  lease = 100,
): ProposalEntry {
  return {
    k: "p",
    v: VERSION,
    e: epoch,
    n: nonce,
    d: device,
    s: `s-${device}`,
    l: lease,
    t: 1,
  };
}

function epochEntry(
  device: string,
  epoch: number,
  nonce: string,
  c: EpochEntry["c"] = [],
  r: string[] = [device],
): EpochEntry {
  return {
    k: "e",
    v: VERSION,
    e: epoch,
    p: epoch - 1,
    n: nonce,
    d: device,
    r,
    c,
    o: [],
    t: 1,
  };
}

describe("control entries and roster", () => {
  test("accepts valid entries and rejects malformed or unknown ones", () => {
    expect(parseControlEntry(hello("device-a"))).not.toBeNull();
    expect(parseControlEntry({ ...hello("device-a"), v: 99 })).toBeNull();
    expect(parseControlEntry({ ...hello("device-a"), k: "z" })).toBeNull();
    expect(parseControlEntry({ ...hello("device-a"), d: "" })).toBeNull();
    expect(parseControlEntry({ k: "a", v: 2, e: 1, n: "x", d: "a", s: "s", t: 1 })).toBeNull();
    expect(
      parseControlEntry({
        k: "a",
        v: 2,
        e: 1,
        n: "x",
        d: "a",
        s: "s",
        w: "unsent",
        x: [],
        t: 1,
      }),
    ).toBeNull();
    const parsed = parseControlEntries([
      hello("a"),
      { k: "p", v: 2 },
      { bogus: true },
    ]);
    expect(parsed.entries).toHaveLength(1);
    expect(parsed.ignored).toBe(2);
  });

  test("roster folds hello, ack and epoch adds, and retire removes", () => {
    const entries: ControlEntry[] = [
      hello("a"),
      hello("b"),
      epochEntry("a", 1, "n1", [], ["a", "b", "c"]),
      { k: "r", v: 2, e: 1, d: "a", x: "c", t: 1 },
    ];
    expect(rosterFromEntries(entries).devices).toEqual(["a", "b"]);
    expect(rosterFromEntries([...entries, hello("c")]).devices).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(rosterFromEntries([hello("a")], 1).overflow).toBe(false);
    expect(
      rosterFromEntries([hello("a"), hello("b"), hello("c")], 2).overflow,
    ).toBe(true);
  });

  test("current epoch is the highest e and ties pick the smallest nonce", () => {
    const first = epochEntry("a", 2, "zzz");
    const second = epochEntry("b", 2, "aaa");
    expect(currentEpoch([first, second]).entry?.n).toBe("aaa");
    expect(currentEpoch([second, first]).entry?.n).toBe("aaa");
    const higher = epochEntry("c", 3, "zzz");
    expect(currentEpoch([first, second, higher]).epoch).toBe(3);
    expect(currentEpoch([hello("a")]).epoch).toBe(0);
  });

  test("prune keeps the newest hello, recent acks and proposals and retire", () => {
    const oldHello: HelloEntry = { ...hello("a"), t: 1 };
    const newHello: HelloEntry = { ...hello("a"), t: 2 };
    const oldAck: AckEntry = {
      k: "a",
      v: VERSION,
      e: 1,
      n: "old",
      d: "b",
      s: "s-b",
      x: [],
      t: 1,
    };
    const recentAck: AckEntry = { ...oldAck, e: 4, n: "new" };
    const kept = pruneControlEntries(
      [
        oldHello,
        oldAck,
        newHello,
        proposal("a", 4, "p4"),
        { k: "r", v: VERSION, e: 4, d: "a", x: "c", t: 1 },
        recentAck,
      ],
      5,
    );
    expect(kept).toContain(newHello);
    expect(kept).not.toContain(oldHello);
    expect(kept).not.toContain(oldAck);
    expect(kept).toContain(recentAck);
    expect(kept.some((entry) => entry.k === "r")).toBe(true);
    expect(kept.some((entry) => entry.k === "p")).toBe(true);
  });
});

describe("coverage and base audit", () => {
  function summaryOfSet(): Y.Doc {
    const doc = new Y.Doc();
    doc.getMap<string>("elements").set("a", "1");
    doc.getMap<string>("elements").set("b", "2");
    doc.getMap<string>("elements").delete("b");
    return doc;
  }

  function ackFrom(doc: Y.Doc, device: string, nonce: string): AckEntry {
    const summary = summarizeDoc(doc);
    return {
      k: "a",
      v: VERSION,
      e: 1,
      n: nonce,
      d: device,
      s: `s-${device}`,
      x: [summaryToWire("draw.excalidraw.md", summary)],
      t: 1,
    };
  }

  test("a usable ack is covered by the current summaries", () => {
    const doc = summaryOfSet();
    const ack = ackFrom(doc, "b", "n1");
    const summaries = new Map([
      ["draw.excalidraw.md", summarizeDoc(doc)],
    ]);
    expect(ackUsable(summaries, ack)).toBe(true);
    expect(coverageProblem(summaries, [ack])).toBeNull();

    const refusal: AckEntry = {
      k: "a",
      v: VERSION,
      e: 1,
      n: "n1",
      d: "b",
      s: "s-b",
      w: "unsent",
      t: 1,
    };
    expect(ackUsable(summaries, refusal)).toBe(false);
    expect(coverageProblem(summaries, [refusal])).toContain("cannot acknowledge (unsent)");
  });

  test("coverage fails when a struct, tombstone or document is missing", () => {
    const doc = new Y.Doc();
    doc.getMap<string>("elements").set("a", "1");
    doc.getMap<string>("elements").delete("a");
    const full = summarizeDoc(doc);
    const ack = ackFrom(doc, "b", "n1");

    const empty = new Map([["draw.excalidraw.md", { sv: new Map(), structs: [], ds: [] }]]);
    expect(ackUsable(empty, ack)).toBe(false);
    expect(coverageProblem(empty, [ack])).toContain("waiting for b");

    const structsOnly = new Map([
      ["draw.excalidraw.md", { sv: full.sv, structs: full.structs, ds: [] }],
    ]);
    expect(ackUsable(structsOnly, ack)).toBe(false);
    expect(coverageProblem(structsOnly, [ack])).toContain("deleted");

    const noDoc = new Map<string, ReturnType<typeof summarizeDoc>>();
    expect(coverageProblem(noDoc, [ack])).toContain("document this device lacks");
  });

  test("base audit refuses an epoch whose c this device does not cover", () => {
    const doc = new Y.Doc();
    doc.getMap<string>("elements").set("a", "1");
    const wire = summaryToWire("draw.excalidraw.md", summarizeDoc(doc));
    const missingWire = summaryToWire("other.excalidraw.md", summarizeDoc(doc));
    const full = new Map([["draw.excalidraw.md", summarizeDoc(doc)]]);

    expect(baseAuditProblem(full, [epochEntry("a", 1, "n", [wire])])).toBeNull();
    expect(
      baseAuditProblem(full, [epochEntry("a", 2, "n", [missingWire])]),
    ).toContain("epoch 2 needs document other.excalidraw.md");
    expect(
      baseAuditProblem(new Map(), [epochEntry("a", 1, "n", [wire])]),
    ).toContain("does not hold");
  });
});

describe("fenced clear between two clients", () => {
  const DRAWING = "Board.excalidraw.md";

  function setup(): {
    a: SimClient;
    b: SimClient;
    network: SimNetwork;
  } {
    const a = new SimClient("dev-a");
    const b = new SimClient("dev-b");
    const network = new SimNetwork([a, b]);
    network.hello();
    a.transport.getDoc(DRAWING).text.insert(0, "first");
    a.transport.flushNow();
    network.pump();
    b.transport.getDoc(DRAWING).text.insert(5, " second");
    b.transport.flushNow();
    network.pump();
    return { a, b, network };
  }

  async function clear(
    network: SimNetwork,
    client: SimClient,
    options: {
      manual?: boolean;
      leaseMs?: number;
      graceMs?: number;
      freezeMs?: number;
      confirmOverride?: (ignored: string[], detail: string) => Promise<boolean>;
      beforeReplace?: (original: string) => Promise<void>;
      withPeers?: boolean;
      nonce?: string;
      rememberedEpoch?: number;
    } = {},
  ) {
    const leaseMs = options.leaseMs ?? 40;
    const graceMs = options.graceMs ?? 10;
    const freezeMs = options.freezeMs ?? 500;
    const run = () =>
      runFencedClear(client.transport, {
        deviceId: client.deviceId,
        sessionId: `session-${client.deviceId}`,
        manual: options.manual ?? true,
        rememberedEpoch: options.rememberedEpoch ?? 0,
        leaseMs,
        graceMs,
        freezeMs,
        settleMs: 0,
        nonce: options.nonce ?? "nonce-1",
        beforeReplace: options.beforeReplace ?? (async () => undefined),
        confirmOverride: options.confirmOverride,
      });
    if (options.withPeers === false) return await run();
    return await runClearWithPeers(network, run, freezeMs, graceMs);
  }

  test("clears with both clients acked and writes one epoch entry", async () => {
    const { a, b, network } = setup();
    const result = await clear(network, a);
    expect(result.outcome).toBe("compacted");
    expect(result.epoch).toBe(1);

    network.pump();
    const entries = parseControlEntries(a.transport.controlEntries()).entries;
    const info = currentEpoch(entries);
    expect(info.epoch).toBe(1);
    expect(info.entry?.d).toBe("dev-a");
    expect([...(info.entry?.r ?? [])].sort()).toEqual(["dev-a", "dev-b"]);
    expect(info.entry?.o).toEqual([]);
    expect(info.entry?.c.map((wire) => wire[0])).toEqual([DRAWING]);

    const parsed = parseLog(a.sink.content);
    expect(parsed.records.map((record) => record.docId)).toContain(DRAWING);
    expect(parsed.records.some((record) => isControlDoc(record.docId))).toBe(true);
    expect(a.transport.stats().docs).toBe(1);
    expect(a.transport.getDoc(DRAWING).text.toString()).toBe("first second");
    expect(b.transport.getDoc(DRAWING).text.toString()).toBe("first second");

    // Both control docs converge on the new epoch after delivery.
    await waitFor(
      () =>
        currentEpoch(
          parseControlEntries(b.transport.controlEntries()).entries,
        ).epoch === 1,
    );

    // A second clear of the compact log does not bump the epoch.
    const again = await clear(network, a);
    expect(again.outcome).toBe("already-compact");
  });

  test("refuses when a peer stays silent, and a manual override records it", async () => {
    const { a, network } = setup();
    const before = a.sink.content;

    const refused = await clear(network, a, { withPeers: false, leaseMs: 30, graceMs: 0 });
    expect(refused.outcome).toBe("refused-unacked");
    expect(refused.refusedDevices).toEqual(["dev-b"]);
    // The proposal stays in the log, but the compacted snapshot was not put in place.
    expect(a.sink.content.startsWith(before)).toBe(true);
    expect(parseLog(a.sink.content).records.some((record) => record.docId === DRAWING)).toBe(true);
    expect(a.transport.isFrozen()).toBe(false);

    const automatic = await clear(network, a, {
      withPeers: false,
      manual: false,
      leaseMs: 30,
      graceMs: 0,
      confirmOverride: async () => true,
    });
    expect(automatic.outcome).toBe("refused-unacked");

    const overridden = await clear(network, a, {
      withPeers: false,
      manual: true,
      leaseMs: 30,
      graceMs: 0,
      nonce: "nonce-2",
      confirmOverride: async (devices) => devices[0] === "dev-b",
    });
    expect(overridden.outcome).toBe("compacted");
    expect(overridden.overridden).toEqual(["dev-b"]);
    const entry = currentEpoch(
      parseControlEntries(a.transport.controlEntries()).entries,
    ).entry;
    expect(entry?.o).toEqual(["dev-b"]);
  });

  test("a manual clear of an older log jumps above the remembered epoch", async () => {
    const { a, b, network } = setup();
    const result = await clear(network, a, { rememberedEpoch: 5 });
    expect(result.outcome).toBe("compacted");
    expect(result.epoch).toBe(6);
    network.pump();

    const info = currentEpoch(
      parseControlEntries(a.transport.controlEntries()).entries,
    );
    expect(info.epoch).toBe(6);
    expect(info.entry?.p).toBe(0);
    await waitFor(() => !b.transport.isFrozen());
    expect(b.transport.getDoc(DRAWING).text.toString()).toBe("first second");
  });

  test("a peer frozen after its ack keeps editing and repairs after the epoch", async () => {
    const { a, b, network } = setup();
    let injected = false;

    const result = await clear(network, a, {
      freezeMs: 1500,
      beforeReplace: async () => {
        if (injected) return;
        injected = true;
        // B acked and is frozen; this edit is held in its document/pending.
        b.transport.getDoc(DRAWING).text.insert(0, "late ");
        expect(b.transport.isFrozen()).toBe(true);
        expect(b.sink.content).not.toContain("late");
      },
    });
    expect(result.outcome).toBe("compacted");
    network.pump();

    await waitFor(() => b.sink.content !== a.sink.content || b.transport.currentText().length > 0);
    await waitFor(() =>
      parseLog(b.sink.content).records.some((record) => record.docId === DRAWING && record.update.length > 0),
    );

    // Deliver the post-ack line to A.
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && b.sink.content !== network.text) {
      network.pump();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    network.pump();
    await waitFor(() => {
      network.pump();
      return (
        a.transport.getDoc(DRAWING).text.toString() === "late first second" &&
        b.transport.getDoc(DRAWING).text.toString() === "late first second"
      );
    });
    expect(b.transport.isFrozen()).toBe(false);
  });

  test("refuses when local history is unresolved or cannot be published", async () => {
    const sink = new MemorySink();
    sink.dropAppends = true;
    const a = new SimClient("dev-a", 0, 5, sink);
    a.transport.getDoc(DRAWING).text.insert(0, "lost");
    a.transport.flushNow();
    const result = await runFencedClear(a.transport, {
      deviceId: "dev-a",
      sessionId: "s",
      manual: true,
      leaseMs: 200,
      graceMs: 200,
      freezeMs: 200,
      settleMs: 0,
      nonce: "n",
      beforeReplace: async () => undefined,
    });
    expect(result.outcome).toBe("refused-unsent");
    expect(result.detail).toBe(DRAWING);
  });

  test("refuses a base audit that this device cannot cover", async () => {
    const a = new SimClient("dev-a");
    a.transport.getDoc(DRAWING).text.insert(0, "local");
    a.transport.flushNow();
    const source = new Y.Doc();
    source.getMap<string>("elements").set("x", "1");
    const wire = summaryToWire("Other.excalidraw.md", summarizeDoc(source));
    a.transport.appendControl(epochEntry("dev-a", 1, "old", [wire]));
    const result = await runFencedClear(a.transport, {
      deviceId: "dev-a",
      sessionId: "s",
      manual: true,
      leaseMs: 30,
      graceMs: 0,
      freezeMs: 200,
      settleMs: 0,
      nonce: "n",
      beforeReplace: async () => undefined,
    });
    expect(result.outcome).toBe("refused-audit");
    expect(result.detail).toContain("epoch 1 needs document Other.excalidraw.md");
  });

  test("refuses a roster above the cap", async () => {
    const a = new SimClient("dev-a");
    for (let index = 0; index < 17; index += 1) {
      a.transport.appendControl(hello(`device-${index}`));
    }
    const result = await runFencedClear(a.transport, {
      deviceId: "dev-a",
      sessionId: "s",
      manual: true,
      leaseMs: 30,
      graceMs: 0,
      freezeMs: 200,
      settleMs: 0,
      nonce: "n",
      beforeReplace: async () => undefined,
    });
    expect(result.outcome).toBe("refused-roster-full");
  });
});

describe("fixed multi-device test vectors", () => {
  test("a peer with an extra struct or tombstone blocks coverage until repaired", () => {
    const doc = new Y.Doc();
    const updates: Uint8Array[] = [];
    doc.on("update", (update: Uint8Array) => updates.push(update));
    doc.getMap<string>("elements").set("a", "1");
    doc.getMap<string>("elements").delete("a");
    const full = summarizeDoc(doc);
    const text = summarizeUpdate(updates[0]!);
    expect(unsentSet(full, text).empty).toBe(false);
    const ack = {
      k: "a" as const,
      v: VERSION,
      e: 1,
      n: "n",
      d: "peer",
      s: "s-peer",
      x: [summaryToWire("doc.md", full)],
      t: 1,
    };
    expect(ackUsable(new Map([["doc.md", text]]), ack)).toBe(false);
    expect(ackUsable(new Map([["doc.md", full]]), ack)).toBe(true);
    expect(acksFor([ack], 1, "n")).toHaveLength(1);
    expect(acksFor([ack], 1, "other")).toHaveLength(0);
  });
});
