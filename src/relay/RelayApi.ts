import type { App } from "obsidian";

export interface RelayUser {
  id: string;
  name: string;
}

export interface RelaySnapshot {
  available: boolean;
  canRegister: boolean;
  canUnregister: boolean;
  currentUser: RelayUser | null;
  /** Why the API is unusable, or null when both required methods exist. */
  reason: string | null;
}

export type RelayApiV0 = Record<string, unknown>;

interface PluginsHost {
  plugins?: {
    plugins?: Record<string, unknown>;
  };
}

/**
 * Relay's API is reachable only through the plugin registry. `app.plugins` is
 * not part of Obsidian's public typings, so the access is narrowed explicitly.
 */
function pluginRegistry(app: App): Record<string, unknown> | null {
  const host = app as unknown as PluginsHost;
  return host.plugins?.plugins ?? null;
}

/**
 * Resolve `app.plugins.plugins["system3-relay"].api.v0` fresh on every call.
 * Relay throws through retained objects after it unloads, so callers must not
 * cache this value across reloads.
 */
export function resolveRelayApi(app: App): RelayApiV0 | null {
  const registry = pluginRegistry(app);
  const relay = registry?.["system3-relay"];
  if (!relay || typeof relay !== "object") return null;
  const api = (relay as { api?: unknown }).api;
  if (!api || typeof api !== "object") return null;
  const v0 = (api as { v0?: unknown }).v0;
  if (!v0 || typeof v0 !== "object" || Array.isArray(v0)) return null;
  return v0 as RelayApiV0;
}

export function inspectRelayApi(v0: RelayApiV0 | null): RelaySnapshot {
  if (!v0) {
    return {
      available: false,
      canRegister: false,
      canUnregister: false,
      currentUser: null,
      reason: "Relay API is not published (system3-relay:api-ready has not fired)",
    };
  }

  const canRegister = typeof v0.registerTextView === "function";
  const canUnregister = typeof v0.unregisterTextView === "function";

  let currentUser: RelayUser | null = null;
  if (typeof v0.getCurrentUser === "function") {
    try {
      const raw = (v0.getCurrentUser as () => unknown)();
      if (raw && typeof raw === "object") {
        const record = raw as Record<string, unknown>;
        if (typeof record.id === "string" && typeof record.name === "string") {
          currentUser = { id: record.id, name: record.name };
        }
      }
    } catch {
      currentUser = null;
    }
  }

  let reason: string | null = null;
  if (!canRegister || !canUnregister) {
    reason = "registerTextView or unregisterTextView is missing";
  }

  return { available: true, canRegister, canUnregister, currentUser, reason };
}

export function inspectRelay(app: App): RelaySnapshot {
  return inspectRelayApi(resolveRelayApi(app));
}

/** Version string from Relay's manifest, when the plugin is installed. */
export function relayPluginVersion(app: App): string | null {
  const registry = pluginRegistry(app);
  const relay = registry?.["system3-relay"];
  if (!relay || typeof relay !== "object") return null;
  const manifest = (relay as { manifest?: unknown }).manifest;
  if (!manifest || typeof manifest !== "object") return null;
  const version = (manifest as { version?: unknown }).version;
  return typeof version === "string" && version.length > 0 ? version : null;
}

/**
 * Ask Relay to treat the transport view as a live text view. Relay confirms
 * only that the registration call was accepted, never that a view attached.
 */
export function requestTextViewRegistration(
  api: RelayApiV0 | null,
  pluginId: string,
  viewType: string,
): boolean {
  if (!api || typeof api.registerTextView !== "function") return false;
  const register = api.registerTextView as (
    pluginId: string,
    viewType: string,
  ) => void;
  register.call(api, pluginId, viewType);
  return true;
}

/** Remove this plugin's persisted registration. Relay confirms only the call. */
export function requestTextViewRemoval(
  api: RelayApiV0 | null,
  pluginId: string,
  viewType: string,
): boolean {
  if (!api || typeof api.unregisterTextView !== "function") return false;
  const unregister = api.unregisterTextView as (
    pluginId: string,
    viewType: string,
  ) => void;
  unregister.call(api, pluginId, viewType);
  return true;
}
