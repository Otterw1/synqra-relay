import { describe, expect, test } from "bun:test";
import * as Y from "yjs";
import {
  LARGE_LOG_BYTES,
  LARGE_LOG_LINES,
  VERY_LARGE_LOG_BYTES,
  VERY_LARGE_LOG_LINES,
  benchmarkLog,
  logSizeStatus,
} from "../src/relay/LogBenchmark";
import {
  LOG_HEADER,
  encodeLine,
} from "../src/relay/RelayLogCodec";

describe("logSizeStatus", () => {
  test("stays quiet below both limits", () => {
    expect(logSizeStatus(0, 0)).toEqual({
      level: "ok",
      lines: 0,
      bytes: 0,
      message: null,
    });
    expect(logSizeStatus(LARGE_LOG_LINES - 1, LARGE_LOG_BYTES - 1)).toEqual({
      level: "ok",
      lines: LARGE_LOG_LINES - 1,
      bytes: LARGE_LOG_BYTES - 1,
      message: null,
    });
  });

  test("warns when either large limit is reached", () => {
    const byLines = logSizeStatus(LARGE_LOG_LINES, 0);
    expect(byLines.level).toBe("large");
    expect(byLines.message).toBe(
      "Synqra Relay: the transport log is large (~2000 lines, 1 KB). Clearing the log keeps it small; see Settings > Synqra Relay.",
    );

    const byBytes = logSizeStatus(1, LARGE_LOG_BYTES);
    expect(byBytes.level).toBe("large");
    expect(byBytes.message).toBe(
      "Synqra Relay: the transport log is large (~1 lines, 1000 KB). Clearing the log keeps it small; see Settings > Synqra Relay.",
    );
  });

  test("uses the louder warning when a very large limit is reached", () => {
    expect(logSizeStatus(VERY_LARGE_LOG_LINES, 0).level).toBe("very-large");
    expect(logSizeStatus(5, VERY_LARGE_LOG_BYTES).level).toBe("very-large");
    expect(logSizeStatus(50_000, 10_000_000).level).toBe("very-large");
  });

  test("very large wins when both large and very large limits are hit", () => {
    const status = logSizeStatus(12_000, 2_500_000);
    expect(status.level).toBe("very-large");
    expect(status.message).toBe(
      "Synqra Relay: the transport log is very large (~12000 lines, 2.5 MB). Save time to clear it when other devices are idle; see Settings > Synqra Relay.",
    );
  });

  test("formats MB with one decimal and KB as a whole number", () => {
    expect(logSizeStatus(11_000, 1_234_567).message).toContain("1.2 MB");
    expect(logSizeStatus(2_100, 1_234_567).message).toContain("1235 KB");
    expect(logSizeStatus(2_100, 1_234_567).message).not.toContain(".0 KB");
  });
});

describe("benchmarkLog", () => {
  test("parses a small real log and counts records and skipped lines", () => {
    const source = new Y.Doc();
    const updates: Uint8Array[] = [];
    source.on("update", (update: Uint8Array) => updates.push(update));
    const elements = source.getMap<string>("excalidraw_elements");
    elements.set("a", "1");
    elements.set("b", "2");

    const lines = updates.map((update) =>
      encodeLine("Small.excalidraw.md", update),
    );
    const text = `${LOG_HEADER}\n${lines.join("\n")}\nnot a log line\n`;

    const result = benchmarkLog(text);
    expect(result.records).toBe(2);
    expect(result.skipped).toBe(1);
    expect(Number.isFinite(result.parseMs)).toBe(true);
    expect(result.parseMs).toBeGreaterThanOrEqual(0);
  });

  test("counts zero records for an empty log", () => {
    const result = benchmarkLog(`${LOG_HEADER}\n`);
    expect(result.records).toBe(0);
    expect(result.skipped).toBe(0);
    expect(result.parseMs).toBeGreaterThanOrEqual(0);
  });
});
