import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import { mergeLogText } from "../src/relay/CompactionBackup";
import { runFencedClear } from "../src/relay/FencedClear";
import { deriveLogKey } from "../src/relay/LogCrypto";
import {
  encodeLine,
  encodeUpdate,
  parseLog,
} from "../src/relay/RelayLogCodec";
import {
  RelayTransport,
  type TransportSink,
} from "../src/relay/RelayTransport";
import { waitFor } from "./harness/twoClients";

class MemorySink implements TransportSink {
  content = "";
  append(line: string): void {
    this.content += `${line}\n`;
  }
  replace(text: string): boolean {
    this.content = text;
    return true;
  }
  isOpen(): boolean {
    return true;
  }
  text(): string {
    return this.content;
  }
}

const key = deriveLogKey("correct horse battery staple");
const wrongKey = deriveLogKey("wrong passphrase");

function updateBytes(text: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getText("content").insert(0, text);
  return Y.encodeStateAsUpdate(doc);
}

function connected(
  logKey: Uint8Array | null,
  content = "",
): { transport: RelayTransport; sink: MemorySink } {
  const transport = new RelayTransport(0, 5);
  if (logKey) transport.setLogKey(logKey);
  const sink = new MemorySink();
  sink.content = content;
  transport.setSink(sink);
  transport.ingest(content, true);
  transport.sinkReady(sink);
  return { transport, sink };
}

describe("encrypted log lines", () => {
  test("encodeLine writes an e line that only the right key reads", () => {
    const bytes = updateBytes("secret");
    const line = encodeLine("Board.excalidraw.md", bytes, key);
    expect(line).toContain(":e:");
    expect(line).not.toContain(encodeUpdate(bytes));

    const parsed = parseLog(line, key);
    expect(parsed.records).toHaveLength(1);
    expect([...(parsed.records[0]?.update ?? [])]).toEqual([...bytes]);
    expect(parsed.records[0]?.key).toBe(encodeUpdate(bytes));
    expect(parsed.locked).toBeUndefined();

    expect(parseLog(line).records).toHaveLength(0);
    expect(parseLog(line).locked).toBe(1);
    const wrong = parseLog(line, wrongKey);
    expect(wrong.records).toHaveLength(0);
    expect(wrong.locked).toBe(1);
  });

  test("plaintext u lines still parse in a log that also has encrypted lines", () => {
    const doc = new Y.Doc();
    const updates: Uint8Array[] = [];
    doc.on("update", (update: Uint8Array) => updates.push(update));
    doc.getText("content").insert(0, "a");
    doc.getText("content").insert(1, "b");
    const plain = encodeLine("Board.excalidraw.md", updates[0]!);
    const sealed = encodeLine("Board.excalidraw.md", updates[1]!, key);
    const parsed = parseLog(`${plain}\n${sealed}\n`, key);
    expect(parsed.records).toHaveLength(2);
    expect(parsed.locked).toBeUndefined();

    const target = new Y.Doc();
    for (const record of parsed.records) {
      Y.applyUpdate(target, record.update);
    }
    expect(target.getText("content").toString()).toBe("ab");
  });
});

describe("encrypted transport", () => {
  test("writes encrypted lines and a peer with the key applies them", () => {
    const a = connected(key);
    a.transport.getDoc("Board.excalidraw.md").text.insert(0, "secret");
    a.transport.flushNow();
    expect(a.sink.content).toContain(":e:");
    expect(a.sink.content).not.toContain(
      encodeUpdate(Y.encodeStateAsUpdate(a.transport.getDoc("Board.excalidraw.md").doc)),
    );

    const b = connected(key, a.sink.content);
    expect(b.transport.stats().locked).toBe(0);
    expect(
      b.transport.getDoc("Board.excalidraw.md").text.toString(),
    ).toBe("secret");
  });

  test("a client without the key counts locked lines and cannot clear or restore", async () => {
    const writer = connected(key);
    writer.transport.getDoc("Board.excalidraw.md").text.insert(0, "secret");
    writer.transport.flushNow();

    const reader = connected(null, writer.sink.content);
    expect(reader.transport.stats().locked).toBe(1);
    expect(
      reader.transport.getDoc("Board.excalidraw.md").text.toString(),
    ).toBe("");
    expect(await reader.transport.compact()).toBe("locked");
    expect(
      (
        await reader.transport.restore(writer.sink.content, {
          beforeReplace: async () => undefined,
        })
      ).outcome,
    ).toBe("locked");
    // The log text is untouched by the refused operations.
    expect(reader.sink.content).toBe(writer.sink.content);
  });

  test("compaction with the key writes encrypted snapshot lines", async () => {
    const a = connected(key);
    a.transport.getDoc("Board.excalidraw.md").text.insert(0, "snapshot");
    a.transport.flushNow();
    await waitFor(() => !a.transport.hasDataInFlight());
    expect(await a.transport.compact()).toBe("compacted");
    expect(a.transport.stats().locked).toBe(0);

    const locked = parseLog(a.sink.content);
    expect(locked.records).toHaveLength(0);
    expect(locked.locked).toBe(1);
    expect(parseLog(a.sink.content, key).records).toHaveLength(1);
    expect(a.sink.content).toContain(":e:");

    const fresh = connected(key, a.sink.content);
    expect(fresh.transport.stats().locked).toBe(0);
    expect(
      fresh.transport.getDoc("Board.excalidraw.md").text.toString(),
    ).toBe("snapshot");
  });

  test("setting the key after load decrypts the log without a reload", () => {
    const writer = connected(key);
    writer.transport.getDoc("Board.excalidraw.md").text.insert(0, "secret");
    writer.transport.flushNow();

    const reader = connected(null, writer.sink.content);
    expect(reader.transport.stats().locked).toBe(1);
    expect(
      reader.transport.getDoc("Board.excalidraw.md").text.toString(),
    ).toBe("");

    reader.transport.setLogKey(key);
    expect(reader.transport.stats().locked).toBe(0);
    expect(
      reader.transport.getDoc("Board.excalidraw.md").text.toString(),
    ).toBe("secret");
  });

  test("a fenced clear refuses before proposing when lines are locked", async () => {
    const writer = connected(key);
    writer.transport.getDoc("Board.excalidraw.md").text.insert(0, "secret");
    writer.transport.flushNow();
    const reader = connected(null, writer.sink.content);
    const before = reader.sink.content;

    const result = await runFencedClear(reader.transport, {
      deviceId: "dev-a",
      sessionId: "s-a",
      manual: true,
      leaseMs: 10,
      graceMs: 0,
      freezeMs: 100,
      settleMs: 0,
      beforeReplace: async () => undefined,
    });
    expect(result.outcome).toBe("refused-locked");
    expect(reader.sink.content).toBe(before);
  });

  test("restore refuses an encrypted backup without the key", async () => {
    const writer = connected(key);
    writer.transport.getDoc("Board.excalidraw.md").text.insert(0, "backup");
    writer.transport.flushNow();

    const noKey = connected(null);
    const refused = await noKey.transport.restore(writer.sink.content);
    expect(refused.outcome).toBe("locked");
    expect(refused.added).toBe(0);

    const withKey = connected(key);
    const restored = await withKey.transport.restore(writer.sink.content);
    expect(restored.outcome).toBe("restored");
    expect(restored.added).toBe(1);
    expect(
      withKey.transport.getDoc("Board.excalidraw.md").text.toString(),
    ).toBe("backup");
  });

  test("mergeLogText needs the key to read encrypted backups", () => {
    const doc = new Y.Doc();
    doc.getText("content").insert(0, "backup");
    const line = encodeLine(
      "Board.excalidraw.md",
      Y.encodeStateAsUpdate(doc),
      key,
    );
    const header =
      "<!-- synqra-relay transport v1 - do not edit; Yjs updates follow -->";
    const backup = `${header}\n${line}\n`;

    const withKey = mergeLogText(`${header}\n`, backup, key);
    expect(withKey.added).toBe(1);
    expect(withKey.text).toContain(":e:");

    const withoutKey = mergeLogText(`${header}\n`, backup);
    expect(withoutKey.added).toBe(0);
  });
});
