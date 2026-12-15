import { describe, expect, test } from "bun:test";
import {
  checkRelaySetup,
  isInsideSharedFolder,
  setupCheckText,
  sharedFoldersFromRelayData,
  type SetupCheckInput,
} from "../src/relay/RelaySetupCheck";

const base: SetupCheckInput = {
  relayAvailable: true,
  relayVersion: "0.8.12",
  relayReason: null,
  currentUser: "Alex",
  logPath: "Shared/synqra-relay-log.md",
  logExists: true,
  viewOpen: true,
  logLoaded: true,
  sharedFolders: ["Shared"],
};

function item(input: SetupCheckInput, id: string) {
  return checkRelaySetup(input).find((entry) => entry.id === id);
}

describe("isInsideSharedFolder", () => {
  test("accepts the folder itself and nested files", () => {
    expect(isInsideSharedFolder("Shared", ["Shared"])).toBe(true);
    expect(isInsideSharedFolder("Shared/synqra-relay-log.md", ["Shared"])).toBe(
      true,
    );
    expect(isInsideSharedFolder("Team/Shared/Deep/log.md", ["Team/Shared"])).toBe(
      true,
    );
  });

  test("normalizes leading, trailing and repeated slashes", () => {
    expect(isInsideSharedFolder("/Shared/log.md", ["/Shared/"])).toBe(true);
    expect(isInsideSharedFolder("Shared//log.md", ["Shared"])).toBe(true);
    expect(isInsideSharedFolder("Share/log.md", ["//Share//"])).toBe(true);
  });

  test("a prefix that is not a folder boundary is outside", () => {
    expect(isInsideSharedFolder("Shared2/log.md", ["Shared"])).toBe(false);
    expect(isInsideSharedFolder("Shared old/log.md", ["Shared"])).toBe(false);
  });

  test("the vault root covers every path", () => {
    expect(isInsideSharedFolder("synqra-relay-log.md", [""])).toBe(true);
    expect(isInsideSharedFolder("synqra-relay-log.md", ["/"])).toBe(true);
    expect(isInsideSharedFolder("Any/Deep/log.md", ["/"])).toBe(true);
  });

  test("an empty log path is not inside a named folder", () => {
    expect(isInsideSharedFolder("", ["Shared"])).toBe(false);
  });
});

describe("sharedFoldersFromRelayData", () => {
  test("returns null when nothing looks like a shared folder", () => {
    expect(sharedFoldersFromRelayData(null)).toBeNull();
    expect(sharedFoldersFromRelayData({})).toBeNull();
    expect(sharedFoldersFromRelayData({ folders: ["Notes"] })).toBeNull();
    expect(sharedFoldersFromRelayData("not json")).toBeNull();
  });

  test("reads a list of folder strings under a shared-folder key", () => {
    const folders = sharedFoldersFromRelayData({
      settings: { sharedFolders: ["Shared/", "/Team"] },
    });
    expect(folders).toEqual(["Shared", "Team"]);
  });

  test("reads object entries with common path fields and nested data", () => {
    const folders = sharedFoldersFromRelayData({
      relay: {
        foldersShared: [
          { name: "Shared", id: "1" },
          { vaultPath: "Team/Draw" },
          "Third",
        ],
      },
      other: true,
    });
    expect(folders).toEqual(["Shared", "Team/Draw", "Third"]);
  });

  test("handles a JSON string and ignores unrelated arrays", () => {
    const folders = sharedFoldersFromRelayData(
      JSON.stringify({
        sharedFolders: ["Shared", { path: "Alpha" }],
        recentFiles: ["Secret.md"],
      }),
    );
    expect(folders).toEqual(["Alpha", "Shared"]);
  });

  test("deduplicates folders and keeps the root folder marker", () => {
    const folders = sharedFoldersFromRelayData({
      sharedFolders: ["/", "", "/"],
    });
    expect(folders).toEqual([""]);
  });
});

describe("checkRelaySetup", () => {
  test("reports a healthy setup", () => {
    const items = checkRelaySetup(base);
    expect(items.map((entry) => entry.status)).toEqual([
      "ok",
      "ok",
      "ok",
      "ok",
      "ok",
    ]);
    expect(item(base, "relay")?.detail).toContain("0.8.12");
    expect(item(base, "relayUser")?.detail).toContain("Alex");
  });

  test("reports a missing Relay with its reason", () => {
    const relay = item(
      { ...base, relayAvailable: false, relayReason: "API not ready" },
      "relay",
    );
    expect(relay?.status).toBe("fail");
    expect(relay?.detail).toBe("API not ready");
  });

  test("warns on a missing Relay user and a missing log file fails", () => {
    const items = checkRelaySetup({ ...base, currentUser: null, logExists: false });
    expect(items.find((entry) => entry.id === "relayUser")?.status).toBe("warn");
    expect(items.find((entry) => entry.id === "logFile")?.status).toBe("fail");
  });

  test("distinguishes a loading, closed and ready transport view", () => {
    expect(item({ ...base, logLoaded: false }, "transportView")?.status).toBe(
      "warn",
    );
    const closed = item({ ...base, viewOpen: false }, "transportView");
    expect(closed?.status).toBe("warn");
    expect(closed?.detail).toContain("Open transport view");
    expect(item(base, "transportView")?.status).toBe("ok");
  });

  test("shared folder is unknown without Relay data and names the satellite gate", () => {
    const unknown = item({ ...base, sharedFolders: null }, "sharedFolder");
    expect(unknown?.status).toBe("unknown");
    expect(unknown?.detail.toLowerCase()).toContain("cannot tell");
    expect(unknown?.detail).toContain("<relay name> (connected)");
  });

  test("shared folder warns when the log is outside the known folders", () => {
    const warn = item(
      { ...base, logPath: "Notes/log.md", sharedFolders: ["Shared"] },
      "sharedFolder",
    );
    expect(warn?.status).toBe("warn");
    expect(warn?.detail).toContain("Notes/log.md");
    expect(warn?.detail).toContain("may be incomplete");
    expect(warn?.detail).toContain("<relay name> (connected)");
  });
});

describe("setupCheckText", () => {
  test("formats every status and ends with the attachment gate", () => {
    const text = setupCheckText([
      { id: "a", label: "Relay API", status: "ok", detail: "fine" },
      { id: "b", label: "User", status: "warn", detail: "missing" },
      { id: "c", label: "Log", status: "fail", detail: "gone" },
      { id: "d", label: "Folder", status: "unknown", detail: "cannot tell" },
    ]);
    expect(text).toContain("Synqra Relay setup check");
    expect(text).toContain("[OK] Relay API: fine");
    expect(text).toContain("[WARN] User: missing");
    expect(text).toContain("[FAIL] Log: gone");
    expect(text).toContain("[UNKNOWN] Folder: cannot tell");
    expect(text.endsWith(
      'Relay does not confirm attachment. Check Relay\'s satellite button on both devices: it must read "<relay name> (connected)".',
    )).toBe(true);
  });
});
