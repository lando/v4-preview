import {
  type ManagedRuntimeTeardownResolution,
  assertManagedRuntimeBaseUsable,
  resolveManagedRuntimeTeardown,
} from "@lando/container-runtime/podman/managed-runtime-dir";
import { Effect } from "effect";
import { type LocatedUninstall, runtimeBaseSeams } from "./uninstall-input";
import { canonicalPurgeTarget } from "./uninstall-plan-protection";
import {
  type PurgeProtection,
  type ResolvedProtectedPath,
  overlappingHoles,
  removeExcept,
} from "./uninstall-protected-paths";
import { defaultRemoveRuntimeDir } from "./uninstall-runtime-dir";
import { leftoverUninstallRuntimeDirError } from "./uninstall-runtime-error";

export const removeUninstallRuntime = async (input: {
  readonly target: string;
  readonly options: LocatedUninstall;
  readonly exists: (path: string) => boolean;
  readonly refreshProtection: () => Promise<PurgeProtection | undefined>;
  readonly privateRuntimeResolution: ManagedRuntimeTeardownResolution | undefined;
  readonly holesFor: (holes: readonly ResolvedProtectedPath[]) => readonly ResolvedProtectedPath[];
}): Promise<readonly string[] | undefined> => {
  const { target, options, exists, refreshProtection, privateRuntimeResolution, holesFor } = input;
  const { userDataRoot } = options.paths.roots;
  const state = await refreshProtection();
  if (state?._tag === "blocked") throw state.error;
  const teardownResolution =
    state !== undefined && process.platform === "linux"
      ? (privateRuntimeResolution ??
        (await Effect.runPromise(resolveManagedRuntimeTeardown(target, runtimeBaseSeams(options)))))
      : undefined;
  const privateRuntime = teardownResolution?.privateRuntimeDir;
  if (privateRuntime !== undefined) {
    // Revalidate the selected base before any destructive cleanup, never falling through.
    await Effect.runPromise(assertManagedRuntimeBaseUsable(privateRuntime, runtimeBaseSeams(options)));
  }
  const keptIn = async (path: string): Promise<readonly string[]> => {
    if (state?._tag !== "open") return [];
    const canonical = await canonicalPurgeTarget(path);
    return canonical === undefined ? [] : overlappingHoles(canonical, state.holes).map((hole) => hole.path);
  };
  const kept = [
    ...(await keptIn(target)),
    ...(privateRuntime === undefined ? [] : await keptIn(privateRuntime)),
  ];
  if (kept.length > 0 && state?._tag === "open") {
    const holes = holesFor(state.holes);
    return [
      ...(await removeExcept(target, holes)),
      ...(privateRuntime === undefined ? [] : await removeExcept(privateRuntime, holes)),
    ];
  }
  if (options.remove === undefined) {
    await defaultRemoveRuntimeDir(target, {
      userDataRoot,
      hostEnv: options.env ?? process.env,
      ...(options.runtimeDirSeams === undefined ? {} : { runtimeDirSeams: options.runtimeDirSeams }),
      ...(teardownResolution === undefined ? {} : { teardownResolution }),
    });
  } else {
    await options.remove(target);
  }
  // Verify removal: lingering mounts or processes can survive a
  // successful-looking rm and would leave the runtime half-removed.
  if (exists(target)) {
    throw leftoverUninstallRuntimeDirError(target, exists);
  }
};
