/**
 * Pure classifier and diagnostic copy for Traefik file-provider watcher failures.
 * Operates only on already-captured log text; no IO, Effect, or platform reads.
 */

import type { HostPlatform } from "@lando/sdk/schema";

export type WatcherFailureClass = "inotify-limit" | "disk" | "permission" | "other";

export const WATCHER_FAILURE_SUMMARIES = {
  "inotify-limit": "inotify or file-descriptor resources could not be allocated",
  disk: "the filesystem reported an error",
  permission: "access was denied",
  other: "the file watcher failed",
} as const satisfies Readonly<Record<WatcherFailureClass, string>>;

export const WATCHER_FAILURE_CLASSES = [
  "inotify-limit",
  "disk",
  "permission",
  "other",
] as const satisfies ReadonlyArray<WatcherFailureClass>;

export const DETAIL_MAX_CHARS = 300;

export type WatcherRemediation = {
  readonly kind: "manual";
  readonly description: string;
  readonly command?: string;
};

const START_MARKER = "starting provider *file.provider";

const DIRECTORY_READ_MARKERS = [
  // Initial read before watching.
  "unable to read directory",
  // Reread after a watched change.
  "reading directory",
] as const;

const CONTEXT_MARKERS = [
  "error creating file watcher",
  "error adding file watcher",
  ...DIRECTORY_READ_MARKERS,
] as const;

const readsDirectory = (lower: string): boolean =>
  DIRECTORY_READ_MARKERS.some((marker) => lower.includes(marker));

const hasContextMarker = (lower: string): boolean => CONTEXT_MARKERS.some((marker) => lower.includes(marker));

export const boundWatcherDetail = (text: string): string => {
  const trimmed = text.trim();
  if (trimmed.length <= DETAIL_MAX_CHARS) return trimmed;
  return `${trimmed.slice(0, DETAIL_MAX_CHARS - 1)}…`;
};

const classifyLine = (line: string): WatcherFailureClass | undefined => {
  const lower = line.toLowerCase();
  if (!hasContextMarker(lower)) return undefined;

  // 1. EMFILE from fsnotify.NewWatcher (and "in system" variant).
  if (lower.includes("error creating file watcher") && lower.includes("too many open files")) {
    return "inotify-limit";
  }

  // 2. ENOSPC from inotify_add_watch means fs.inotify.max_user_watches is exhausted,
  // NOT that the disk is full. Must run before the directory-read ENOSPC -> disk rule.
  if (lower.includes("error adding file watcher") && lower.includes("no space left on device")) {
    return "inotify-limit";
  }

  // 3. Permission (any context marker, including directory reads).
  if (lower.includes("permission denied")) {
    return "permission";
  }

  // 4. Disk health / filesystem errors.
  if (
    lower.includes("input/output error") ||
    lower.includes("read-only file system") ||
    lower.includes("structure needs cleaning")
  ) {
    return "disk";
  }

  // 5. Real disk ENOSPC when reading the directory (not inotify_add_watch).
  if (readsDirectory(lower) && lower.includes("no space left on device")) {
    return "disk";
  }

  // 6. Recognized file-provider context with an unclassified errno.
  return "other";
};

export const classifyWatcherFailure = (
  logText: string,
): { readonly failureClass: WatcherFailureClass; readonly detail: string } | undefined => {
  if (logText.length === 0) return undefined;

  const lines = Bun.stripANSI(logText).split("\n");
  let start = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line?.toLowerCase().includes(START_MARKER) === true) {
      start = index + 1;
    }
  }

  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined) continue;
    const failureClass = classifyLine(line);
    if (failureClass === undefined) continue;
    return {
      failureClass,
      detail: line.trim(),
    };
  }

  return undefined;
};

export const watcherHostLabel = (input: {
  readonly providerId: string;
  readonly platform: HostPlatform;
}): string => {
  switch (input.platform) {
    case "linux":
      return "this Linux host";
    case "wsl":
      return "WSL";
    case "darwin":
    case "win32":
      if (input.providerId === "lando") {
        return "the Lando-managed Podman machine";
      }
      return `the container runtime virtual machine for provider \`${input.providerId}\``;
  }
};

export const watcherRemediations = (
  failureClass: WatcherFailureClass,
  watcherHost: string,
  platform: HostPlatform,
): ReadonlyArray<WatcherRemediation> => {
  switch (failureClass) {
    case "inotify-limit":
      return [
        {
          kind: "manual",
          description:
            platform === "wsl"
              ? "WSL 2 distributions share one kernel. Stop unnecessary watchers under the same user ID across all distributions, including editors and sync tools, then run lando global:restart."
              : `Stop unnecessary file watchers on ${watcherHost}, then run lando global:restart.`,
          command: "lando global:restart",
        },
        {
          kind: "manual",
          description: `Read the configured inotify limits on ${watcherHost}. These limits do not show current usage.`,
          command: "cat /proc/sys/fs/inotify/max_user_watches /proc/sys/fs/inotify/max_user_instances",
        },
        {
          kind: "manual",
          description: `If allocation still fails, ask an administrator to inspect inotify usage, file-descriptor limits, and kernel resources on ${platform === "wsl" ? "the shared WSL kernel" : watcherHost} before changing limits. Lando never changes sysctl for you.`,
        },
      ];
    case "permission":
      return [
        {
          kind: "manual",
          description: `Fix ownership or mode of the Lando proxy config directory on ${watcherHost} as your own user, then run lando global:restart.`,
          command: "lando global:restart",
        },
        {
          kind: "manual",
          description: `Verify the runtime user on ${watcherHost} can read the mounted config directory.`,
        },
      ];
    case "disk":
      return [
        {
          kind: "manual",
          description: `Free space or check the filesystem backing the Lando config directory on ${watcherHost}, then run lando global:restart.`,
          command: "lando global:restart",
        },
        {
          kind: "manual",
          description: `Inspect disk health on ${watcherHost}.`,
        },
      ];
    case "other":
      return [
        {
          kind: "manual",
          description: `Run lando global:restart on ${watcherHost}, then re-check with lando doctor.`,
          command: "lando global:restart",
        },
        {
          kind: "manual",
          description: `Read the captured detail and the Traefik logs on ${watcherHost}.`,
        },
      ];
  }
};

export const watcherRemediationText = (entries: ReadonlyArray<WatcherRemediation>): string =>
  entries
    .map(({ description, command }) =>
      command !== undefined && !description.includes(command)
        ? `${description} Run \`${command}\`.`
        : description,
    )
    .join(" ");
