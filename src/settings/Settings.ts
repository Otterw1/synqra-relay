import {
  DEFAULT_ACK_GRACE_MS,
  DEFAULT_CLEAR_FREEZE_MS,
  DEFAULT_CLEAR_LEASE_MS,
  EPOCH_CAP,
} from "../relay/ProtocolControl";
import { isRecord } from "../utils/records";

export interface ProtocolMemoryEntry {
  /** Highest epoch this device has ever seen for the log path. */
  epoch: number;
  /** Roster last known for the log, so the settings panel can name devices. */
  devices: string[];
}

export interface Settings {
  /**
   * Markdown file that carries the Yjs update log. It must live in a folder
   * Relay shares; Relay's public API cannot tell whether a folder is shared.
   */
  transportLogPath: string;
  /** Open the transport view in the right sidebar on startup. */
  openTransportOnStart: boolean;
  showStatusBar: boolean;
  /**
   * Compact the log once the last Excalidraw pane closes. Off by default:
   * a clear rewrites the shared log and can replace another device's unsent
   * edits, and only this device's panes can be observed.
   */
  clearLogWhenIdle: boolean;
  /** Schema version, so a pre-backup configuration can opt in again. */
  settingsVersion: number;
  /** Fenced clear protocol: hello, acknowledgements, epochs and coverage. */
  multiDeviceProtocol: boolean;
  /** How long the clear creator waits for acknowledgements. */
  clearLeaseMs: number;
  /** How long a peer freezes its own data appends after an ack. */
  clearFreezeMs: number;
  /** Extra collection window after the lease while acks still arrive. */
  ackGraceMs: number;
  /** Optional passphrase; non-empty encrypts new log lines. */
  logPassphrase: string;
  /** Random device identity for the protocol; filled on first run. */
  deviceId: string;
  /** Persisted epoch memory per log path hash, for rollback detection. */
  protocolMemory: Record<string, ProtocolMemoryEntry>;
}

/**
 * 2 made auto-clear opt-in and added local backups. A stored version 1 (or an
 * object without a version) had auto-clear on by default, so it is disabled
 * once instead of silently keeping a background rewrite the user never chose.
 * 3 adds the multi-device protocol, encryption settings and epoch memory.
 */
export const SETTINGS_VERSION = 3;
/** The version where auto-clear became an explicit opt-in. */
export const AUTO_CLEAR_SAFE_VERSION = 2;

export const DEFAULT_SETTINGS: Settings = {
  transportLogPath: "synqra-relay-log.md",
  openTransportOnStart: true,
  showStatusBar: true,
  clearLogWhenIdle: false,
  settingsVersion: SETTINGS_VERSION,
  multiDeviceProtocol: true,
  clearLeaseMs: DEFAULT_CLEAR_LEASE_MS,
  clearFreezeMs: DEFAULT_CLEAR_FREEZE_MS,
  ackGraceMs: DEFAULT_ACK_GRACE_MS,
  logPassphrase: "",
  deviceId: "",
  protocolMemory: {},
};

/**
 * Normalize a user-entered vault path. Backslashes become slashes, leading and
 * repeated slashes are removed, and a `.md` extension is enforced because the
 * transport rides on a Markdown text view.
 */
export function normalizeLogPath(value: string): string {
  const collapsed = value
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\/+/, "")
    .replace(/\/+/g, "/")
    .replace(/\/+$/, "");
  if (collapsed.length === 0) return DEFAULT_SETTINGS.transportLogPath;
  return collapsed.toLowerCase().endsWith(".md") ? collapsed : `${collapsed}.md`;
}

function duration(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** Keep valid per-log epoch memory, drop anything malformed. */
export function normalizeProtocolMemory(
  raw: unknown,
): Record<string, ProtocolMemoryEntry> {
  const result: Record<string, ProtocolMemoryEntry> = {};
  if (!isRecord(raw)) return result;
  for (const [key, value] of Object.entries(raw)) {
    if (key.length === 0 || key.length > 128) continue;
    if (!isRecord(value)) continue;
    const epoch =
      typeof value.epoch === "number" &&
      Number.isInteger(value.epoch) &&
      value.epoch >= 0 &&
      value.epoch <= EPOCH_CAP
        ? value.epoch
        : 0;
    const devices = Array.isArray(value.devices)
      ? value.devices
          .filter(
            (item): item is string =>
              typeof item === "string" && item.length > 0,
          )
          .slice(0, 64)
      : [];
    result[key] = { epoch, devices };
  }
  return result;
}

export function normalizeSettings(raw: unknown): Settings {
  const record = isRecord(raw) ? raw : {};
  const stored = settingsVersionOf(raw) ?? 1;
  return {
    transportLogPath:
      typeof record.transportLogPath === "string"
        ? normalizeLogPath(record.transportLogPath)
        : DEFAULT_SETTINGS.transportLogPath,
    openTransportOnStart:
      typeof record.openTransportOnStart === "boolean"
        ? record.openTransportOnStart
        : DEFAULT_SETTINGS.openTransportOnStart,
    showStatusBar:
      typeof record.showStatusBar === "boolean"
        ? record.showStatusBar
        : DEFAULT_SETTINGS.showStatusBar,
    clearLogWhenIdle:
      stored >= AUTO_CLEAR_SAFE_VERSION && record.clearLogWhenIdle === true,
    settingsVersion: SETTINGS_VERSION,
    multiDeviceProtocol:
      typeof record.multiDeviceProtocol === "boolean"
        ? record.multiDeviceProtocol
        : DEFAULT_SETTINGS.multiDeviceProtocol,
    clearLeaseMs: duration(
      record.clearLeaseMs,
      DEFAULT_SETTINGS.clearLeaseMs,
      500,
      120_000,
    ),
    clearFreezeMs: duration(
      record.clearFreezeMs,
      DEFAULT_SETTINGS.clearFreezeMs,
      500,
      600_000,
    ),
    ackGraceMs: duration(
      record.ackGraceMs,
      DEFAULT_SETTINGS.ackGraceMs,
      0,
      120_000,
    ),
    logPassphrase:
      typeof record.logPassphrase === "string" ? record.logPassphrase : "",
    deviceId: typeof record.deviceId === "string" ? record.deviceId : "",
    protocolMemory: normalizeProtocolMemory(record.protocolMemory),
  };
}

/** Stored schema version; null when nothing has been saved yet. */
export function settingsVersionOf(raw: unknown): number | null {
  if (!isRecord(raw)) return null;
  return typeof raw.settingsVersion === "number" ? raw.settingsVersion : 1;
}

/** True when the old default had left auto-clear on in stored settings. */
export function autoClearWasEnabled(raw: unknown): boolean {
  return isRecord(raw) && raw.clearLogWhenIdle === true;
}

/** Whether this stored configuration needs the auto-clear-off migration. */
export function needsAutoClearMigration(raw: unknown): boolean {
  const version = settingsVersionOf(raw);
  return version !== null && version < AUTO_CLEAR_SAFE_VERSION;
}

/** Random base64url device or session id (12 chars = 72 bits by default). */
export function randomId(length = 12): string {
  const bytes = new Uint8Array(Math.ceil((length * 3) / 4));
  globalThis.crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "")
    .slice(0, length);
}
