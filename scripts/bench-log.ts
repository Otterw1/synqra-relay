/**
 * Synthetic long-log benchmark for the transport log.
 *
 * Run with: bun scripts/bench-log.ts
 *
 * It builds a log with 5000 distinct Yjs updates from one real document, then
 * measures the three costs a load pays: the full text parse, the per-record
 * summary walk, and applying every record to a fresh document.
 */
import * as Y from "yjs";
import { summarizeUpdate } from "../src/relay/CompactionProtocol";
import { logSizeStatus } from "../src/relay/LogBenchmark";
import {
  LOG_HEADER,
  encodeLine,
  parseLog,
} from "../src/relay/RelayLogCodec";

const UPDATE_COUNT = 5000;

const source = new Y.Doc();
const updates: Uint8Array[] = [];
source.on("update", (update: Uint8Array) => {
  updates.push(update);
});

const elements = source.getMap<string>("excalidraw_elements");
for (let index = 0; index < UPDATE_COUNT; index += 1) {
  elements.set(
    `element-${index}`,
    JSON.stringify({
      id: `element-${index}`,
      type: "rectangle",
      x: index,
      y: index * 2,
      width: 120,
      height: 80,
      version: 1,
      versionNonce: index * 7,
      isDeleted: false,
      updated: 1_700_000_000_000 + index,
    }),
  );
}

const lines = updates.map((update) =>
  encodeLine("Bench.excalidraw.md", update),
);
const text = `${LOG_HEADER}\n${lines.join("\n")}\n`;
const bytes = new TextEncoder().encode(text).length;
const size = logSizeStatus(lines.length, bytes);

console.log(`Updates: ${updates.length}`);
console.log(`Lines: ${lines.length}`);
console.log(`Bytes: ${bytes} (${(bytes / 1_000_000).toFixed(2)} MB)`);
console.log(`Size warning: ${size.level}${size.message ? ` - ${size.message}` : ""}`);

let parseTotal = 0;
let parsed = { records: 0, skipped: 0 };
for (let run = 0; run < 3; run += 1) {
  const started = performance.now();
  const result = parseLog(text);
  parseTotal += performance.now() - started;
  parsed = { records: result.records.length, skipped: result.skipped };
}
console.log(
  `Full parse: ${(parseTotal / 3).toFixed(2)} ms average over 3 runs (${parsed.records} records, ${parsed.skipped} skipped)`,
);

const summaryStarted = performance.now();
const parsedOnce = parseLog(text);
let rangeCount = 0;
for (const record of parsedOnce.records) {
  rangeCount += summarizeUpdate(record.update).structs.length;
}
const summaryMs = performance.now() - summaryStarted;
console.log(
  `Summarize every record: ${summaryMs.toFixed(2)} ms (${rangeCount} struct ranges)`,
);

const replayStarted = performance.now();
const target = new Y.Doc();
for (const record of parsedOnce.records) {
  Y.applyUpdate(target, record.update);
}
const replayMs = performance.now() - replayStarted;
console.log(
  `Apply to a fresh document: ${replayMs.toFixed(2)} ms (${target.getMap("excalidraw_elements").size} elements)`,
);
