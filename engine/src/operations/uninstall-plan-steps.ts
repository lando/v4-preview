import { lstatSync } from "node:fs";
import { normalizeHostPlatform } from "@lando/paths";
import { causeMessage, isErrnoCode } from "@lando/sdk/errors";
import { Result } from "effect";
import { inspectShellenvBlocks } from "../host/shell-profile";
import { inspectOwnedExecutable } from "../install/owned-executable";
import type { ManagedProviderMachineClassification } from "../runtime/managed-provider-machine";
import type { DiscoveredApp, UninstallMode, UninstallPlanStep, UninstallStepStatus } from "./uninstall";
import { ownsShellenvRoot, tryReadText } from "./uninstall-input";

export const pathStatus = (path: string, exists: (path: string) => boolean): UninstallStepStatus =>
  exists(path) ? "owned" : "skipped";

/**
 * `exists()` follows links and reports ELOOP or EACCES as absent. A path `lstat` cannot read is
 * still present. ENOENT is absent unless the injected probe says otherwise.
 */
export const linkedPathStatus = (path: string, exists: (path: string) => boolean): UninstallStepStatus => {
  try {
    lstatSync(path);
    return "owned";
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT")) return exists(path) ? "owned" : "skipped";
    return "owned";
  }
};

export const installedBinaryStep = (recordFile: string, destination?: string): UninstallPlanStep => {
  const ownership = inspectOwnedExecutable({
    recordFile,
    platform: normalizeHostPlatform(),
    ...(destination === undefined ? {} : { destination }),
  });
  const base = { id: "installed-binary", label: "installed binary", destructive: true };
  if (Result.isSuccess(ownership))
    return {
      ...base,
      target: ownership.success.path,
      status: "owned",
      detail: `The install record ${recordFile} proves ownership of this Lando 4 executable.`,
    };
  const error = ownership.failure;
  const target = error.destination ?? recordFile;
  const detail = `${error.reason}: ${error.message} ${error.remediation}`;
  switch (error.reason) {
    case "no-record":
      return {
        ...base,
        target,
        status: "skipped",
        detail: `${detail} No executable is owned without ${recordFile}.`,
      };
    case "record-invalid":
      return { ...base, target, status: "manual", detail: `${detail} The install record must be repaired.` };
    case "destination-unreadable":
      if (error.destination !== undefined) {
        try {
          lstatSync(error.destination);
        } catch (cause) {
          if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
            return {
              ...base,
              target,
              status: "skipped",
              detail: `The recorded executable ${target} is already absent.`,
            };
        }
      }
      return { ...base, target, status: "user-owned", detail };
    case "foreign-basename":
    case "path-mismatch":
    case "not-regular-file":
    case "digest-mismatch":
    case "size-mismatch":
      return { ...base, target, status: "user-owned", detail };
    default: {
      const exhaustive: never = error.reason;
      return exhaustive;
    }
  }
};

const keepDataProtectedStepIds = new Set([
  "managed-provider-machines",
  "podman-network-definitions",
  "runtime-service",
  "managed-provider-runtime",
  "mutagen-binary",
  "mutagen-agents",
  "host-proxy-sessions",
  "global-app-state",
  "caches",
  "user-data-root",
  "user-cache-root",
  "running-apps",
  "user-conf-root",
]);

export const managedProviderMachineStep = (
  classification: ManagedProviderMachineClassification,
): UninstallPlanStep => {
  const base = { id: "managed-provider-machines", label: "managed provider machines", destructive: true };
  const machineName = classification.name ?? "lando";
  switch (classification.ownership) {
    case "owned":
      return {
        ...base,
        target: machineName,
        status: "owned",
        detail: `Remove the Lando-created managed provider machine "${machineName}".`,
      };
    case "not-owned":
      return {
        ...base,
        target: machineName,
        status: "user-owned",
        detail: `The "${machineName}" provider machine was not created by Lando; remove it manually with \`podman machine rm ${machineName}\` if you no longer need it.`,
      };
    case "ambiguous":
      return {
        ...base,
        target: "Lando-managed provider machines",
        status: "manual",
        detail:
          "Provider machine ownership could not be determined from setup state; review and remove Lando-managed provider machines manually.",
      };
    case "absent":
      return {
        ...base,
        target: "Lando-managed provider machines",
        status: "skipped",
        detail: "No managed provider machine is recorded in setup state.",
      };
  }
};

export const shellEntriesStep = (
  profilePath: string,
  exists: (path: string) => boolean,
  readText: (path: string) => string,
  ownership: { readonly mode: UninstallMode | undefined; readonly userDataRoot: string },
): UninstallPlanStep => {
  const base = {
    id: "shell-entries",
    label: "shell entries",
    target: profilePath,
    destructive: false,
  };
  if (!exists(profilePath)) {
    return {
      ...base,
      status: "skipped",
      detail: "No shell profile with a Lando shellenv block is present.",
    };
  }
  const content = tryReadText(profilePath, readText);
  if (content === undefined) {
    return {
      ...base,
      status: "manual",
      detail:
        "Could not read the shell profile. Review it and remove this installation's shellenv block by hand.",
    };
  }
  const blocks = inspectShellenvBlocks(content, ownsShellenvRoot(ownership.userDataRoot));
  if (!blocks.found) {
    return {
      ...base,
      status: "skipped",
      detail: "No delimited Lando shellenv block is present in the shell profile.",
    };
  }
  if (ownership.mode !== "purge") {
    return {
      ...base,
      status: "manual",
      detail: "Strip the delimited Lando shellenv block from the shell profile.",
    };
  }
  return {
    ...base,
    status: blocks.manual ? "manual" : blocks.stripped ? "owned" : "user-owned",
    detail: [
      ...(blocks.stripped
        ? ["Strip this install's delimited Lando shellenv blocks from the shell profile."]
        : []),
      ...blocks.foreignRoots.map((root) => `Leave the shellenv block for data root ${root} in place.`),
      ...(blocks.manual
        ? [
            "A shellenv block has a missing or unparseable data root; remove it by hand if it belongs to this install.",
          ]
        : []),
    ].join(" "),
  };
};

export const stepWithMode = (step: UninstallPlanStep, mode: UninstallMode): UninstallPlanStep => {
  if (mode === "keep-data" && keepDataProtectedStepIds.has(step.id)) {
    return {
      ...step,
      status: "skipped",
      detail:
        step.id === "running-apps"
          ? "Preserved by --keep-data; rerun with --purge to check for running apps."
          : step.id === "managed-provider-machines"
            ? "Preserved by --keep-data because the managed machine contains app volumes; --purge removes it."
            : step.id === "podman-network-definitions"
              ? "Preserved by --keep-data along with the managed machine; review after --purge."
              : step.id === "managed-provider-runtime"
                ? "Preserved by --keep-data to retain machine ownership state and the runtime bundle."
                : step.id === "mutagen-binary" || step.id === "mutagen-agents"
                  ? "Preserved by --keep-data so accelerated file-sync sessions can reconnect."
                  : step.id === "runtime-service" || step.id === "host-proxy-sessions"
                    ? "Preserved by --keep-data so running Lando apps retain runtime connectivity."
                    : "Preserved by --keep-data; rerun with --purge to remove this state.",
    };
  }
  return step;
};

export const buildRunningAppsStep = async (
  userDataRoot: string,
  userCacheRoot: string,
  listDiscoveredApps?: (userDataRoot: string, userCacheRoot: string) => Promise<ReadonlyArray<DiscoveredApp>>,
): Promise<UninstallPlanStep> => {
  const base = {
    id: "running-apps",
    label: "running Lando apps and provider resources",
    destructive: true,
  };
  if (listDiscoveredApps === undefined) {
    // Fail closed: cannot verify safety, so refuse to proceed
    return {
      ...base,
      target: "Lando apps",
      status: "user-owned" as const,
      detail:
        "Cannot verify whether Lando apps are running; discovery failed (container runtime unavailable). Uninstall cannot proceed safely.",
    };
  }
  try {
    const apps = await listDiscoveredApps(userDataRoot, userCacheRoot);
    if (apps.length === 0) {
      return {
        ...base,
        target: "Lando apps",
        status: "owned" as const,
        detail:
          "No running Lando apps found. Will clean up leftover Lando-labeled containers, networks and volumes, then this cache root's built images on host Docker and Podman before deleting caches. Foreign tags and in-use images are retained.",
      };
    }
    const appList = apps.map((app) => app.appId).join(", ");
    return {
      ...base,
      target: `${apps.length} app${apps.length === 1 ? "" : "s"}: ${appList}`,
      status: "owned" as const,
      detail: `Found ${apps.length} running Lando app${apps.length === 1 ? "" : "s"}. Will stop and remove ${apps.length === 1 ? "it" : "them"} along with unused Lando networks and volumes, then this cache root's built images on host Docker and Podman before deleting caches. Foreign tags and in-use images are retained.`,
    };
  } catch (cause) {
    // Fail closed: discovery failed, cannot verify safety
    const error = causeMessage(cause);
    return {
      ...base,
      target: "Lando apps",
      status: "user-owned" as const,
      detail: `Cannot verify whether Lando apps are running; discovery failed: ${error.replace(/\.+$/u, "")}. Uninstall cannot proceed safely.`,
    };
  }
};
