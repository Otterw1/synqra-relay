/**
 * First-run and on-demand setup checks.
 *
 * Relay's public API cannot confirm which folders are shared, and it does not
 * confirm that it attached to the transport view. These checks therefore stay
 * honest: the shared-folder item is `unknown` when Relay's saved data does not
 * list folders, and the satellite button remains the final gate.
 */

export type SetupCheckStatus = "ok" | "warn" | "fail" | "unknown";

export interface SetupCheckItem {
  id: string;
  label: string;
  status: SetupCheckStatus;
  detail: string;
}

export interface SetupCheckInput {
  relayAvailable: boolean;
  relayVersion: string | null;
  relayReason: string | null;
  currentUser: string | null;
  logPath: string;
  logExists: boolean;
  viewOpen: boolean;
  logLoaded: boolean;
  sharedFolders: string[] | null;
}

const SATELLITE_GATE =
  'Check Relay\'s satellite button on both devices: it must read "<relay name> (connected)".';

const SHARED_FOLDER_KEY = /(share(d)?|shared).*folder|folder.*share(d)?/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Vault paths compared without a leading or trailing slash. */
export function normalizeFolderPath(value: string): string {
  return value
    .trim()
    .replaceAll("\\", "/")
    .replace(/\/+/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
}

/**
 * True when `logPath` is the folder itself or sits anywhere below it.
 *
 * An empty folder string or `/` means the vault root and covers every path.
 * The comparison is exact after slash normalization, so `Shared2/x.md` is not
 * inside `Shared`.
 */
export function isInsideSharedFolder(
  logPath: string,
  folders: readonly string[],
): boolean {
  const path = normalizeFolderPath(logPath);
  for (const raw of folders) {
    const folder = normalizeFolderPath(raw);
    if (folder.length === 0) return true;
    if (path.length === 0) continue;
    if (path === folder || path.startsWith(`${folder}/`)) return true;
  }
  return false;
}

function collectFolderValues(value: unknown, out: Set<string>): void {
  if (typeof value === "string") {
    out.add(normalizeFolderPath(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") {
        out.add(normalizeFolderPath(item));
      } else if (isRecord(item)) {
        for (const field of ["path", "name", "folderPath", "vaultPath"]) {
          const fieldValue = item[field];
          if (typeof fieldValue === "string") {
            out.add(normalizeFolderPath(fieldValue));
          }
        }
      }
    }
    return;
  }
  if (isRecord(value)) {
    for (const field of ["path", "name", "folderPath", "vaultPath"]) {
      const fieldValue = value[field];
      if (typeof fieldValue === "string") out.add(normalizeFolderPath(fieldValue));
    }
  }
}

function walkRelayData(value: unknown, out: Set<string>, depth: number): void {
  if (depth > 32) return;
  if (Array.isArray(value)) {
    for (const item of value) walkRelayData(item, out, depth + 1);
    return;
  }
  if (!isRecord(value)) return;

  for (const [key, child] of Object.entries(value)) {
    if (SHARED_FOLDER_KEY.test(key)) collectFolderValues(child, out);
    walkRelayData(child, out, depth + 1);
  }
}

/**
 * Best-effort list of shared folders from Relay's saved plugin data.
 *
 * Relay owns that file and may change its shape. This only reads folder paths
 * found under a key whose name mentions shared folders, and returns null when
 * nothing usable is found. A null answer means "cannot tell", never
 * "not shared".
 */
export function sharedFoldersFromRelayData(raw: unknown): string[] | null {
  try {
    if (typeof raw === "string") {
      try {
        return sharedFoldersFromRelayData(JSON.parse(raw));
      } catch {
        return null;
      }
    }
    const found = new Set<string>();
    walkRelayData(raw, found, 0);
    if (found.size === 0) return null;
    return [...found].sort();
  } catch {
    return null;
  }
}

/** Check every setup item, in a stable order, without touching the vault. */
export function checkRelaySetup(input: SetupCheckInput): SetupCheckItem[] {
  const items: SetupCheckItem[] = [];

  if (input.relayAvailable) {
    items.push({
      id: "relay",
      label: "Relay API",
      status: "ok",
      detail: input.relayVersion
        ? `Relay API is available (version ${input.relayVersion}).`
        : "Relay API is available.",
    });
  } else {
    items.push({
      id: "relay",
      label: "Relay API",
      status: "fail",
      detail: input.relayReason ?? "Relay API is not available.",
    });
  }

  if (input.currentUser) {
    items.push({
      id: "relayUser",
      label: "Relay user",
      status: "ok",
      detail: `Relay reports user "${input.currentUser}".`,
    });
  } else {
    items.push({
      id: "relayUser",
      label: "Relay user",
      status: "warn",
      detail:
        "Relay has not reported a user yet. Check that Relay is enabled and signed in.",
    });
  }

  if (input.logExists) {
    items.push({
      id: "logFile",
      label: "Transport log file",
      status: "ok",
      detail: `Transport log file "${input.logPath}" exists.`,
    });
  } else {
    items.push({
      id: "logFile",
      label: "Transport log file",
      status: "fail",
      detail: `Transport log file "${input.logPath}" is missing. Check Transport log file in settings.`,
    });
  }

  if (input.viewOpen && input.logLoaded) {
    items.push({
      id: "transportView",
      label: "Transport view",
      status: "ok",
      detail: "Transport view is open and the log is loaded.",
    });
  } else if (input.viewOpen) {
    items.push({
      id: "transportView",
      label: "Transport view",
      status: "warn",
      detail: "Transport view is open but the log is still loading.",
    });
  } else {
    items.push({
      id: "transportView",
      label: "Transport view",
      status: "warn",
      detail:
        "Transport view is closed. Run Synqra Relay: Open transport view and keep it open in the sidebar.",
    });
  }

  const folders = input.sharedFolders ?? [];
  if (folders.length === 0) {
    items.push({
      id: "sharedFolder",
      label: "Shared folder",
      status: "unknown",
      detail: `Cannot tell whether "${input.logPath}" is inside a Relay shared folder. Relay's saved settings do not list shared folders. ${SATELLITE_GATE}`,
    });
  } else if (isInsideSharedFolder(input.logPath, folders)) {
    items.push({
      id: "sharedFolder",
      label: "Shared folder",
      status: "ok",
      detail:
        input.logPath === ""
          ? "The log is in the vault root, which Relay lists as a shared folder."
          : "The log path is inside a Relay shared folder listed in Relay's saved settings.",
    });
  } else {
    items.push({
      id: "sharedFolder",
      label: "Shared folder",
      status: "warn",
      detail: `"${input.logPath}" is outside the Relay shared folders found in Relay's saved settings. That list may be incomplete. ${SATELLITE_GATE}`,
    });
  }

  return items;
}

/** Plain text report for a modal or the clipboard. */
export function setupCheckText(items: readonly SetupCheckItem[]): string {
  const lines = ["Synqra Relay setup check", ""];
  for (const item of items) {
    lines.push(`[${item.status.toUpperCase()}] ${item.label}: ${item.detail}`);
  }
  lines.push("");
  lines.push(
    'Relay does not confirm attachment. Check Relay\'s satellite button on both devices: it must read "<relay name> (connected)".',
  );
  return lines.join("\n");
}
