import { lstat, mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";

import {
  type PluginNewResult,
  type PluginScaffoldInput,
  materializePluginScaffold,
} from "@lando/engine/operations/plugin-scaffold";
import { mapFailures } from "@lando/sdk/command-result";
import { NotImplementedError, PluginAuthoringError, causeMessage } from "@lando/sdk/errors";
import { Effect } from "effect";
import {
  type AuthoringKitSource,
  preparePluginAuthoring,
  sdkVendorFileName,
} from "../../plugins/authoring-kit";
import { authoringManifestPins } from "../../plugins/authoring-kit/dependencies";

/** Everything `meta:plugin:new` decided, except the kit that supplies the pins. */
export type StagedPluginScaffold = Omit<PluginScaffoldInput, "authoring">;

export interface StagedPluginInput {
  readonly scaffold: StagedPluginScaffold;
  /** Resolved kit; a test may hand in a payload that fails on purpose. */
  readonly source: AuthoringKitSource;
}

const commandError = (message: string, remediation: string): NotImplementedError =>
  new NotImplementedError({ message, commandId: "meta:plugin:new", remediation });

const attempt = <A>(action: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause: unknown) =>
      cause instanceof NotImplementedError
        ? cause
        : commandError(`Unable to ${action}.`, causeMessage(cause)),
  });

const lstatOrUndefined = (path: string) =>
  lstat(path).catch((cause: unknown) => {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
    throw cause;
  });

const STAGE_NAME = ".lando-plugin-scaffold.stage";

const stageExists = (stage: string): NotImplementedError =>
  commandError(
    `Plugin scaffold stage already exists: ${stage}.`,
    `Wait for the other scaffold command to finish. If it was terminated and the stage remains, remove only ${stage} and retry.`,
  );

/**
 * The destination may be absent or an empty directory. Anything else is somebody else's
 * work, and Lando never writes over it.
 */
const assertDestinationAvailable = async (destination: string): Promise<void> => {
  const entry = await lstatOrUndefined(destination);
  if (entry === undefined) return;
  if (!entry.isDirectory() || entry.isSymbolicLink())
    throw commandError(
      `Plugin scaffold destination already exists and is not a directory: ${destination}.`,
      "Choose an empty directory path. Overwriting files is not supported.",
    );
  const entries = await readdir(destination);
  if (entries.includes(STAGE_NAME)) throw stageExists(join(destination, STAGE_NAME));
  if (entries.length > 0)
    throw commandError(
      `Plugin scaffold destination already exists and is not empty: ${destination}.`,
      "Choose an empty destination directory. Overwriting scaffolds is not supported.",
    );
};

/**
 * Publish every complete top-level entry the scaffold produced. Each entry moves only when
 * the destination does not already hold that name, so a concurrent write is refused rather
 * than replaced.
 */
const publishStagedEntries = async (stage: string, destination: string): Promise<void> => {
  if ((await readdir(destination)).some((entry) => entry !== STAGE_NAME))
    throw commandError(
      `Plugin scaffold destination changed while it was being created: ${destination}.`,
      "Rerun the command into an empty directory; Lando never replaces an existing entry.",
    );
  for (const entry of (await readdir(stage)).sort()) {
    const target = join(destination, entry);
    if ((await lstatOrUndefined(target)) !== undefined)
      throw commandError(
        `Plugin scaffold destination changed while it was being created: ${target}.`,
        "Rerun the command into an empty directory; Lando never replaces an existing entry.",
      );
    await rename(join(stage, entry), target);
  }
};

const createStage = async (destination: string, stage: string): Promise<string> => {
  await mkdir(destination, { recursive: true });
  try {
    await mkdir(stage);
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "EEXIST") throw stageExists(stage);
    throw cause;
  }
  return stage;
};

/**
 * Build the whole plugin project inside a stage directory in the destination, install the
 * authoring kit there, and only then move the finished entries into place. A failed or
 * interrupted preparation therefore leaves the destination exactly as it was: empty when it
 * started empty, and untouched when it held nothing of Lando's.
 */
export const materializeStagedPlugin = Effect.fn("PluginNewScaffold.materialize")(function* (
  input: StagedPluginInput,
): Effect.fn.Return<PluginNewResult, NotImplementedError | PluginAuthoringError> {
  const { scaffold, source } = input;
  const stage = join(scaffold.destination, STAGE_NAME);
  yield* attempt("inspect the plugin scaffold destination", () =>
    assertDestinationAvailable(scaffold.destination),
  );
  return yield* Effect.acquireUseRelease(
    attempt("create the plugin scaffold stage", () => createStage(scaffold.destination, stage)),
    (created) =>
      Effect.gen(function* () {
        const scaffolded = yield* Effect.uninterruptible(
          attempt("scaffold plugin", () =>
            materializePluginScaffold({
              ...scaffold,
              destination: created,
              authoring: authoringManifestPins(source.plan.descriptor),
            }),
          ),
        );
        yield* preparePluginAuthoring(created, { source }).pipe(
          mapFailures(
            (failure) =>
              new PluginAuthoringError({
                pluginRoot: scaffold.destination,
                message: failure.message.replaceAll(created, scaffold.destination),
                remediation: `${failure.remediation.replaceAll(created, scaffold.destination)} Rerun meta:plugin:new in the same destination.`,
                ...(failure.packageName === undefined ? {} : { packageName: failure.packageName }),
                ...(failure.expected === undefined ? {} : { expected: failure.expected }),
                ...(failure.actual === undefined ? {} : { actual: failure.actual }),
              }),
          ),
        );
        yield* Effect.uninterruptible(
          attempt("publish the plugin scaffold", () => publishStagedEntries(created, scaffold.destination)),
        );
        return {
          ...scaffolded,
          destination: scaffold.destination,
          files: [
            ...scaffolded.files,
            `vendor/${sdkVendorFileName(source.plan.descriptor.sdkDigest)}`,
          ].sort(),
        };
      }),
    // The release runs on failure, interruption, and success alike; after publication the
    // stage is an empty directory.
    (created) => Effect.promise(() => rm(created, { recursive: true, force: true })),
  );
});
