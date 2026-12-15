import { describe, expect, test } from "bun:test";
import {
  AUTO_CLEAR_SAFE_VERSION,
  autoClearWasEnabled,
  DEFAULT_SETTINGS,
  needsAutoClearMigration,
  normalizeLogPath,
  normalizeProtocolMemory,
  normalizeSettings,
  randomId,
  SETTINGS_VERSION,
  settingsVersionOf,
} from "../src/settings/Settings";

describe("normalizeLogPath", () => {
  test("adds the Markdown extension", () => {
    expect(normalizeLogPath("folder\\drawing")).toBe("folder/drawing.md");
  });

  test("removes surrounding slashes", () => {
    expect(normalizeLogPath("  /My Folder/  ")).toBe("My Folder.md");
  });

  test("falls back to the default for an empty value", () => {
    expect(normalizeLogPath("")).toBe(DEFAULT_SETTINGS.transportLogPath);
  });

  test("keeps an existing extension", () => {
    expect(normalizeLogPath("a.MD")).toBe("a.MD");
  });
});

describe("normalizeSettings", () => {
  test("returns defaults for missing data", () => {
    expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS);
  });

  test("ignores values of the wrong type", () => {
    expect(
      normalizeSettings({
        transportLogPath: 42,
        openTransportOnStart: "yes",
        showStatusBar: 0,
        clearLogWhenIdle: "yes",
      }),
    ).toEqual(DEFAULT_SETTINGS);
  });

  test("keeps valid values", () => {
    expect(
      normalizeSettings({
        transportLogPath: "relay/log",
        openTransportOnStart: false,
        showStatusBar: false,
        clearLogWhenIdle: false,
      }),
    ).toEqual({
      transportLogPath: "relay/log.md",
      openTransportOnStart: false,
      showStatusBar: false,
      clearLogWhenIdle: false,
      settingsVersion: SETTINGS_VERSION,
      multiDeviceProtocol: true,
      clearLeaseMs: 15000,
      clearFreezeMs: 30000,
      ackGraceMs: 10000,
      logPassphrase: "",
      deviceId: "",
      protocolMemory: {},
    });
  });

  test("auto-clear is off by default for multi-device use", () => {
    expect(DEFAULT_SETTINGS.clearLogWhenIdle).toBe(false);
    expect(normalizeSettings({}).clearLogWhenIdle).toBe(false);
  });

  test("a pre-backup configuration does not inherit auto-clear", () => {
    // Version 1 had auto-clear on by default; the user never chose it.
    expect(normalizeSettings({ clearLogWhenIdle: true }).clearLogWhenIdle).toBe(
      false,
    );
    expect(
      normalizeSettings({ settingsVersion: 1, clearLogWhenIdle: true })
        .clearLogWhenIdle,
    ).toBe(false);
  });

  test("auto-clear stays on only after an explicit version 2 opt-in", () => {
    const settings = normalizeSettings({
      settingsVersion: SETTINGS_VERSION,
      clearLogWhenIdle: true,
    });
    expect(settings.clearLogWhenIdle).toBe(true);
  });

  test("settingsVersionOf distinguishes a fresh install from stored data", () => {
    expect(settingsVersionOf(null)).toBeNull();
    expect(settingsVersionOf({})).toBe(1);
    expect(settingsVersionOf({ settingsVersion: 2 })).toBe(2);
  });

  test("the migration notice is only needed when auto-clear was on", () => {
    expect(autoClearWasEnabled(null)).toBe(false);
    expect(autoClearWasEnabled({ clearLogWhenIdle: false })).toBe(false);
    expect(autoClearWasEnabled({ clearLogWhenIdle: true })).toBe(true);
  });

  test("only a pre-opt-in configuration needs the auto-clear migration", () => {
    expect(needsAutoClearMigration(null)).toBe(false);
    expect(needsAutoClearMigration({})).toBe(true);
    expect(needsAutoClearMigration({ settingsVersion: 1 })).toBe(true);
    expect(
      needsAutoClearMigration({ settingsVersion: AUTO_CLEAR_SAFE_VERSION }),
    ).toBe(false);
    expect(
      normalizeSettings({
        settingsVersion: AUTO_CLEAR_SAFE_VERSION,
        clearLogWhenIdle: true,
      }).clearLogWhenIdle,
    ).toBe(true);
  });

  test("keeps protocol settings and clamps durations", () => {
    const settings = normalizeSettings({
      settingsVersion: SETTINGS_VERSION,
      multiDeviceProtocol: false,
      clearLeaseMs: 10,
      clearFreezeMs: 9999999,
      ackGraceMs: "soon",
      logPassphrase: "secret words",
      deviceId: "abcdefghijkl",
    });
    expect(settings.multiDeviceProtocol).toBe(false);
    expect(settings.clearLeaseMs).toBe(500);
    expect(settings.clearFreezeMs).toBe(600000);
    expect(settings.ackGraceMs).toBe(DEFAULT_SETTINGS.ackGraceMs);
    expect(settings.logPassphrase).toBe("secret words");
    expect(settings.deviceId).toBe("abcdefghijkl");
  });

  test("drops malformed epoch memory entries", () => {
    expect(
      normalizeProtocolMemory({
        good: { epoch: 4, devices: ["a", "b", 7] },
        badEpoch: { epoch: -1, devices: "x" },
        notObject: 3,
      }),
    ).toEqual({
      good: { epoch: 4, devices: ["a", "b"] },
      badEpoch: { epoch: 0, devices: [] },
    });
    expect(normalizeProtocolMemory("nope")).toEqual({});
  });
});

describe("randomId", () => {
  test("returns a URL-safe id of the requested length", () => {
    const id = randomId(12);
    expect(id).toHaveLength(12);
    expect(/^[A-Za-z0-9_-]+$/.test(id)).toBe(true);
    expect(randomId(8)).toHaveLength(8);
  });
});
