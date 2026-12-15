import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import { parseLog } from "../src/relay/RelayLogCodec";
import { SimClient, SimNetwork, waitFor } from "./harness/twoClients";

const DRAWING = "Board.excalidraw.md";

function freshDocText(text: string, docId = DRAWING): string {
  const doc = new Y.Doc();
  for (const record of parseLog(text).records) {
    if (record.docId === docId) Y.applyUpdate(doc, record.update);
  }
  return doc.getText("content").toString();
}

function dataLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("<!--synqra-relay:"));
}

describe("two-client simulation", () => {
  test("reordered log lines rebuild the same drawing on a fresh client", () => {
    const a = new SimClient("dev-a");
    const b = new SimClient("dev-b");
    const network = new SimNetwork([a, b]);
    network.hello();

    const text = a.transport.getDoc(DRAWING).text;
    text.insert(0, "one");
    a.transport.flushNow();
    network.pump();
    text.insert(3, " two");
    a.transport.flushNow();
    network.pump();
    b.transport.getDoc(DRAWING).text.insert(0, "zero ");
    b.transport.flushNow();
    network.pump();

    const expected = "zero one two";
    expect(a.transport.getDoc(DRAWING).text.toString()).toBe(expected);
    expect(b.transport.getDoc(DRAWING).text.toString()).toBe(expected);

    const lines = dataLines(network.text);
    const shuffled = [...lines].reverse();
    const header = network.text.split(/\r?\n/)[0] ?? "";
    network.deliver(`${header}\n${shuffled.join("\n")}\n`);

    expect(freshDocText(network.text)).toBe(expected);
    expect(a.transport.getDoc(DRAWING).text.toString()).toBe(expected);
    expect(b.transport.getDoc(DRAWING).text.toString()).toBe(expected);
  });

  test("a line dropped by the shared text is republished by a holder", async () => {
    const a = new SimClient("dev-a");
    const b = new SimClient("dev-b");
    const network = new SimNetwork([a, b]);
    network.hello();
    a.transport.getDoc(DRAWING).text.insert(0, "kept");
    a.transport.flushNow();
    network.pump();
    a.transport.getDoc(DRAWING).text.insert(4, " and more");
    a.transport.flushNow();
    network.pump();
    b.transport.getDoc(DRAWING).text.insert(0, "B ");
    b.transport.flushNow();
    network.pump();

    const expected = "B kept and more";
    const lines = dataLines(network.text).filter(
      (line) => !line.includes("control"),
    );
    // Drop one data line that belongs to the drawing, not the control doc.
    const drawingPrefix = lines.find((line) =>
      parseLog(line).records.some((record) => record.docId === DRAWING),
    );
    expect(drawingPrefix).toBeDefined();
    const remaining = dataLines(network.text).filter(
      (line) => line !== drawingPrefix,
    );
    const header = network.text.split(/\r?\n/)[0] ?? "";
    network.deliver(`${header}\n${remaining.join("\n")}\n`);

    let text = network.text;
    let repaired = false;
    const timer = setInterval(() => {
      network.pump();
      const current = network.text;
      if (current !== text) {
        text = current;
        repaired = true;
      }
    }, 5);
    try {
      await waitFor(() => {
        network.pump();
        const fresh = freshDocText(network.text);
        return (
          repaired &&
          fresh === expected &&
          a.transport.getDoc(DRAWING).text.toString() === expected &&
          b.transport.getDoc(DRAWING).text.toString() === expected
        );
      }, 4000);
    } finally {
      clearInterval(timer);
    }

    expect(freshDocText(network.text)).toBe(expected);
    expect(
      parseLog(network.text).records.filter(
        (record) => record.docId === DRAWING,
      ).length,
    ).toBeGreaterThanOrEqual(3);
  });

  test("random draws and line drops converge on both clients", async () => {
    const a = new SimClient("dev-a");
    const b = new SimClient("dev-b");
    const network = new SimNetwork([a, b]);
    network.hello();
    const peers = [a, b];
    let seed = 12345;
    // A fresh drawing per round keeps each repair inside its first 5 s window.
    const drawings = Array.from(
      { length: 6 },
      (_value, index) => `Board-${index}.excalidraw.md`,
    );
    const next = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };

    const timer = setInterval(() => network.pump(), 3);
    try {
      for (let step = 0; step < drawings.length; step += 1) {
        const docId = drawings[step]!;
        const peer = peers[next() % peers.length] ?? a;
        const text = peer.transport.getDoc(docId).text;
        text.insert(0, `${step}a`);
        text.insert(2, `${step}b`);
        peer.transport.flushNow();
        network.pump();

        if (step % 2 === 1) {
          // Simulate Relay dropping one random record line of this drawing.
          const allLines = dataLines(network.text);
          const own = allLines.filter((line) =>
            parseLog(line).records.some((record) => record.docId === docId),
          );
          const dropped = own[next() % own.length];
          const header = network.text.split(/\r?\n/)[0] ?? "";
          if (dropped !== undefined) {
            const kept = allLines.filter((line) => line !== dropped);
            network.deliver(`${header}\n${kept.join("\n")}\n`);
          }
        }
        const expected = a.transport.getDoc(docId).text.toString();
        expect(expected).toBe(`${step}a${step}b`);
        await waitFor(() => {
          network.pump();
          return (
            b.transport.getDoc(docId).text.toString() === expected &&
            freshDocText(network.text, docId) === expected
          );
        }, 4000);
      }
    } finally {
      clearInterval(timer);
    }

    network.pump();
    for (const docId of drawings) {
      expect(a.transport.getDoc(docId).text.toString()).toBe(
        b.transport.getDoc(docId).text.toString(),
      );
      expect(freshDocText(network.text, docId)).toBe(
        a.transport.getDoc(docId).text.toString(),
      );
    }
  });
});
