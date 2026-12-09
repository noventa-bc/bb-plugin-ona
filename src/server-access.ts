// The server access provider bb asks, before it enrolls a new machine, which URL that machine reaches bb at.
import type { ServerAccessProviderDeclaration } from "@get-bb/plugin-sdk";

const OTHERS =
  "The Ona tunnel serves only Ona devboxes. For other machines, set a server URL reachable by machines in bb's settings.";

/** The plugin that owns a key bb builds as `JSON.stringify([pluginId, launchKey])`; null if it is not one. */
function ownerOf(key: string): unknown {
  try {
    const parsed: unknown = JSON.parse(key);
    return Array.isArray(parsed) ? parsed[0] : null;
  } catch {
    return null;
  }
}

/**
 * Ona devboxes reach bb at its own loopback URL: the plugin's SSH tunnel makes that port on the devbox's loopback lead
 * to the daemon-only proxy. Availability names no URL, so bb admits no new origin for it. The grant holds no resource
 * (the tunnel lives as long as the machine), so release frees nothing, and its id is the host's, as bb asks a later
 * grant for the same host to keep its id.
 */
export function tunnelServerAccess(pluginId: string, port: () => number): ServerAccessProviderDeclaration {
  return {
    id: "ona-tunnel",
    displayName: "Ona tunnel",
    description: "Ona devboxes reach bb through the Ona plugin's SSH tunnel. Serves Ona devboxes only.",
    // The kind bb 0.51.0 gives a provider that names none.
    routeKind: "custom",
    availability: () => ({ status: "available" }),
    acquire: async ({ key, hostId }) =>
      ownerOf(key) === pluginId
        ? { id: hostId, serverUrl: `http://127.0.0.1:${port()}` }
        : { status: "failed", message: OTHERS },
    release: async () => {},
  };
}
