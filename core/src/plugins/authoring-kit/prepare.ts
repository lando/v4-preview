import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { type FileIoError, PluginAuthoringError, StateStoreError, causeMessage } from "@lando/sdk/errors";
import { withAdvisoryLockUsing } from "@lando/state-store/lock";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";

import { KIT_LOCK_FILE } from "./catalog.ts";
import type { KitDescriptor } from "./descriptor.ts";
import { inspectInstalledKit } from "./inspect.ts";
import { installAuthoringKit } from "./install.ts";
import {
  authoringError,
  readManagedProject,
  refusedWrite,
  sdkPinMismatch,
  validateDeclaredPins,
} from "./manifest.ts";
import { decideKitInstall, verifyVendorArchive } from "./project.ts";
import { type AuthoringKitSource, loadAuthoringKitSource } from "./source.ts";

export type AuthoringProjectState =
  | { readonly kind: "unmanaged"; readonly pluginRoot: string }
  | {
      readonly kind: "managed";
      readonly pluginRoot: string;
      readonly descriptor: KitDescriptor;
      readonly changed: boolean;
    };

export interface AuthoringKitOptions {
  /** Reuse a payload resolved for an earlier step of the same command. */
  readonly source?: AuthoringKitSource;
}

const attemptError = (pluginRoot: string, action: string, cause: unknown) =>
  cause instanceof PluginAuthoringError
    ? cause
    : authoringError({
        pluginRoot,
        message: `Unable to ${action} for ${pluginRoot}: ${causeMessage(cause)}`,
        remediation:
          "Check that the plugin directory and its node_modules are readable and writable, then rerun the command.",
      });

const attempt = <A>(pluginRoot: string, action: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => attemptError(pluginRoot, action, cause) });

interface ResolvedProject {
  readonly pluginRoot: string;
  /** Absent when the project does not pin the SDK through Lando's vendored archive. */
  readonly source?: AuthoringKitSource;
}

/**
 * Read the project's pins, resolve the kit, and refuse a project that another Lando build
 * or a hand edit left inconsistent. Read-only: nothing here writes or locks.
 */
const resolveProject = Effect.fnUntraced(function* (
  pluginRoot: string,
  options: AuthoringKitOptions,
): Effect.fn.Return<ResolvedProject, PluginAuthoringError> {
  const project = yield* attempt(pluginRoot, "read package.json", () => readManagedProject(pluginRoot));
  if (project === undefined) return { pluginRoot };
  const source = options.source === undefined ? yield* loadAuthoringKitSource(pluginRoot) : options.source;
  const descriptor = source.plan.descriptor;
  if (descriptor.sdkDigest !== project.sdkDigest)
    return yield* Effect.fail(sdkPinMismatch(pluginRoot, descriptor.sdkDigest, project.sdkDigest));
  const pins = validateDeclaredPins(pluginRoot, project, descriptor);
  if (pins !== undefined) return yield* Effect.fail(pins);

  return { pluginRoot, source };
});

interface ProjectProbe {
  readonly descriptor: KitDescriptor;
  readonly source: AuthoringKitSource;
  readonly decision: ReturnType<typeof decideKitInstall>;
}

const probeProject = Effect.fnUntraced(function* (
  pluginRoot: string,
  source: AuthoringKitSource,
): Effect.fn.Return<ProjectProbe, PluginAuthoringError> {
  const descriptor = source.plan.descriptor;
  const installed = yield* attempt(pluginRoot, "inspect the authoring dependencies", () =>
    inspectInstalledKit(pluginRoot, descriptor),
  );
  return { descriptor, source, decision: decideKitInstall({ pluginRoot, descriptor, installed }) };
});

/**
 * Verified on every path that may reuse the project, warm included: a replaced archive is
 * an altered SDK, whatever its marker says. Runs in memory and writes nothing.
 */
const ensureVendorArchive = (pluginRoot: string, probe: ProjectProbe) =>
  attempt(pluginRoot, "read the vendored SDK archive", () =>
    verifyVendorArchive(pluginRoot, probe.descriptor),
  ).pipe(Effect.flatMap((failure) => (failure === undefined ? Effect.void : Effect.fail(failure))));

const managed = (pluginRoot: string, descriptor: KitDescriptor, changed: boolean): AuthoringProjectState => ({
  kind: "managed",
  pluginRoot,
  descriptor,
  changed,
});

/**
 * Validate a managed project without writing anything: declared pins, the vendored archive,
 * and every installed kit package must still be the ones this Lando provides. Publishing a
 * fresh `dist/` uses this instead of preparing dependencies it will never touch.
 */
export const validatePluginAuthoring = Effect.fn("PluginAuthoring.validate")(function* (
  pluginRoot: string,
  options: AuthoringKitOptions = {},
) {
  const project = yield* resolveProject(pluginRoot, options);
  if (project.source === undefined) return { kind: "unmanaged" as const, pluginRoot };
  const probe = yield* probeProject(pluginRoot, project.source);
  if (!probe.decision.ok) return yield* Effect.fail(probe.decision.error);
  yield* ensureVendorArchive(pluginRoot, probe);
  return managed(pluginRoot, probe.descriptor, false);
});

const lockPathFor = async (pluginRoot: string): Promise<string> =>
  join(await realpath(pluginRoot), "node_modules", KIT_LOCK_FILE);

/**
 * Make a managed project editor-ready. A warm project costs one directory probe and one
 * archive check; otherwise the install runs under a project-scoped lock, so two commands
 * on the same checkout serialize instead of racing the same staging directory.
 */
export const preparePluginAuthoring = (
  pluginRoot: string,
  options: AuthoringKitOptions = {},
): Effect.Effect<AuthoringProjectState, FileIoError | PluginAuthoringError, never> =>
  Effect.gen(function* () {
    const project = yield* resolveProject(pluginRoot, options);
    const source = project.source;
    if (source === undefined) return { kind: "unmanaged" as const, pluginRoot };
    const first = yield* probeProject(pluginRoot, source);
    if (!first.decision.ok) return yield* Effect.fail(first.decision.error);
    yield* ensureVendorArchive(pluginRoot, first);
    if (first.decision.decision.warm) return managed(pluginRoot, first.descriptor, false);
    const privateFileAccess = yield* PrivateFileAccessService;
    const lockPath = yield* attempt(pluginRoot, "resolve the authoring lock", () => lockPathFor(pluginRoot));
    return yield* withAdvisoryLockUsing(privateFileAccess, {
      resource: "plugin authoring dependencies",
      wait: "operation",
    })(
      lockPath,
      "meta:plugin:authoring",
      Effect.gen(function* () {
        // Another command may have finished the install while this one waited.
        const probe = yield* probeProject(pluginRoot, source);
        if (!probe.decision.ok) return yield* Effect.fail(probe.decision.error);
        yield* ensureVendorArchive(pluginRoot, probe);
        const decision = probe.decision.decision;
        if (decision.warm) return managed(pluginRoot, probe.descriptor, false);
        const payload = yield* attempt(pluginRoot, "read the authoring dependency payload", () =>
          probe.source.plan.payload(),
        );
        // Interruption cannot cancel a running promise, so the local writes finish before
        // this effect yields again; the advisory lock therefore outlives every write it
        // protects. Payload resolution and the lock wait stay interruptible.
        yield* Effect.uninterruptible(
          Effect.tryPromise({
            try: () =>
              installAuthoringKit({
                pluginRoot,
                descriptor: probe.descriptor,
                payload,
                packages: decision.packages,
                writeVendor: decision.writeVendor,
                writeShim: decision.writeShim,
              }),
            catch: (cause) =>
              refusedWrite(pluginRoot, cause) ??
              attemptError(pluginRoot, "install the authoring dependencies", cause),
          }),
        );
        return managed(pluginRoot, probe.descriptor, true);
      }),
    );
  }).pipe(
    mapFailures((cause) => {
      if (!(cause instanceof StateStoreError)) return cause;
      // The lock is a file in the project, so a full or read-only disk stops it first.
      return (
        refusedWrite(pluginRoot, cause.cause) ??
        authoringError({
          pluginRoot,
          message: `Could not lock the authoring dependencies in ${pluginRoot}: ${cause.message}`,
          remediation: "Wait for the other Lando command using this plugin project to finish, then rerun.",
        })
      );
    }),
    Effect.provide(PrivateFileAccessService.layer),
  );
