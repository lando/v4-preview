import { chmod, lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { PLUGIN_SCAFFOLD_VARIANTS, planPluginScaffold } from "@lando/engine/operations/plugin-scaffold";
import { type TemplateScopes, invalidManifest } from "@lando/scaffold/template";
import { mapFailures } from "@lando/sdk/command-result";
import {
  FileIoError,
  PluginAuthoringError,
  type TemplateTargetError,
  causeMessage,
  safeFileIoError,
} from "@lando/sdk/errors";
import { Effect, Schema } from "effect";
import {
  type AuthoringKitSource,
  authoringManifestPins,
  loadAuthoringKitSource,
  preparePluginAuthoring,
  refusedWrite,
  sdkVendorFileName,
} from "../../plugins/authoring-kit";
import type { AuthoringKitPayload } from "../../plugins/authoring-kit/plan";
import { readTarballSdkIdentity } from "../../plugins/authoring-kit/sdk-package";
import { authoringEvidence, measureAuthoring } from "./authoring-evidence";
import { type Output, checkOutputPath, publish } from "./files";
import { checkDistinctOutputs } from "./plan";

const PluginAnswers = Schema.Struct({
  package: Schema.String,
  variant: Schema.Literals(PLUGIN_SCAFFOLD_VARIANTS),
  cspace: Schema.String,
  description: Schema.String,
});

const attemptError = (root: string, action: string, cause: unknown) =>
  cause instanceof PluginAuthoringError
    ? cause
    : new PluginAuthoringError({
        pluginRoot: root,
        message: `Unable to ${action}: ${causeMessage(cause)}`,
        remediation: "Check the plugin authoring kit and destination, then rerun lando create plugin.",
      });

const attempt = <A>(root: string, action: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => attemptError(root, action, cause) });

const vendorBytes = async (path: string, payload: AuthoringKitPayload): Promise<Uint8Array> => {
  if (payload.kind === "files") {
    const file = payload.files.find((candidate) => candidate.path === path);
    if (file?.bytes !== undefined) return file.bytes;
    if (file?.source !== undefined) return readFile(file.source);
  } else {
    const entry = (await new Bun.Archive(payload.bytes).files(path)).get(path);
    if (entry !== undefined) return new Uint8Array(await entry.arrayBuffer());
  }
  throw new Error(`The authoring kit does not carry ${path}.`);
};

/** Only the resolved bundled plugin template calls this adapter. A template manifest
 * cannot ask to run it, and the result contains the same authored bytes used at apply. */
export const planPluginFiles = Effect.fn("Template.planPluginFiles")(function* (
  scopes: TemplateScopes,
  ordinary: readonly Output[],
  supplied?: AuthoringKitSource,
) {
  const root = scopes.destination.path;
  if (!Schema.is(PluginAnswers)(scopes.answers))
    return yield* Effect.fail(invalidManifest("Expected the bundled plugin questions and variant choices."));
  const answers = scopes.answers;
  const source = supplied ?? (yield* loadAuthoringKitSource(root));
  const descriptor = source.plan.descriptor;
  const rendered = yield* attempt(root, "render the plugin project", async () =>
    planPluginScaffold({
      name: answers.package,
      template: answers.variant,
      cspace: answers.cspace,
      description: answers.description,
      authoring: authoringManifestPins(descriptor),
    }),
  );
  const payload = yield* measureAuthoring(
    "kit-payload",
    attempt(root, "read the plugin authoring kit", source.plan.payload),
  );
  yield* authoringEvidence({
    phase: "kit-payload",
    kind: "payload",
    payload: payload.kind,
    count: descriptor.packages.length,
  });
  const path = `vendor/${sdkVendorFileName(descriptor.sdkDigest)}`;
  const content = yield* attempt(root, "read the vendored SDK archive", async () => {
    const bytes = await vendorBytes(path, payload);
    if ((await readTarballSdkIdentity(bytes)) !== descriptor.sdkDigest)
      throw new Error("The vendored SDK archive does not match the kit's SDK identity.");
    return bytes;
  });
  const outputs: readonly Output[] = [
    ...ordinary,
    ...Object.entries(rendered).map(([path, text]) => ({
      path,
      content: new TextEncoder().encode(text),
      action: "render" as const,
    })),
    { path, content, action: "copy" },
  ];
  yield* checkDistinctOutputs(["node_modules", ...outputs.map((output) => output.path)]);
  for (const output of outputs) yield* checkOutputPath(output.path);
  return {
    outputs,
    // Reuse the exact payload that supplied the archive in the plan.
    source: { ...source, plan: { descriptor, payload: async () => payload } },
  };
});

type PluginFiles = Effect.Success<ReturnType<typeof planPluginFiles>>;

/** Give dependencies the modes every published project has, whatever the kit's source or the umask left. */
const settleDependencies = async (stage: string) => {
  // Lando made this folder with the mode it gives every project folder.
  const directoryMode = (await lstat(join(stage, "vendor"))).mode & 0o777;
  const settleMode = async (path: string): Promise<"directory" | "file"> => {
    const info = await lstat(path);
    if (!info.isDirectory() && !info.isFile())
      throw new Error(`The dependency is not an ordinary file: ${path}`);
    const mode = info.isDirectory() ? directoryMode : (info.mode & 0o111) === 0 ? 0o644 : 0o755;
    if (process.platform !== "win32" && (info.mode & 0o777) !== mode)
      await chmod(path, (info.mode & 0o7000) | mode);
    return info.isDirectory() ? "directory" : "file";
  };
  const directories = [join(stage, "node_modules")];
  for (const directory of directories) {
    await settleMode(directory);
    const paths = (await readdir(directory)).map((name) => join(directory, name));
    for (let offset = 0; offset < paths.length; offset += 16) {
      const batch = paths.slice(offset, offset + 16);
      // Every change ends before a failure lets the stage be removed.
      const settled = await Promise.allSettled(batch.map(settleMode));
      for (const [index, path] of batch.entries()) {
        const entry = settled[index];
        if (entry?.status === "rejected") throw entry.reason;
        if (entry?.value === "directory") directories.push(path);
      }
    }
  }
};

/** Publish the authored files with their offline dependencies, prepared in the folder they are built in. */
export const publishPluginFiles = (
  root: string,
  plan: PluginFiles,
  options?: { readonly verifyDestination?: Effect.Effect<void, TemplateTargetError> },
) =>
  publish(root, plan.outputs, {
    ...options,
    fill: (stage) =>
      Effect.andThen(
        measureAuthoring("kit-materialization", preparePluginAuthoring(stage, { source: plan.source })),
        Effect.uninterruptible(
          Effect.tryPromise({
            try: () => settleDependencies(stage),
            catch: (cause) =>
              refusedWrite(root, cause) ?? attemptError(root, "prepare the plugin dependencies", cause),
          }),
        ),
      ).pipe(
        // The stage is gone by the time anyone reads the error.
        mapFailures((failure) =>
          failure instanceof FileIoError
            ? safeFileIoError("persist", root, failure, failure.reason)
            : new PluginAuthoringError({
                pluginRoot: root,
                message: failure.message.replaceAll(stage, root),
                remediation: failure.remediation.replaceAll(stage, root),
                ...(failure.packageName === undefined ? {} : { packageName: failure.packageName }),
                ...(failure.expected === undefined ? {} : { expected: failure.expected }),
                ...(failure.actual === undefined ? {} : { actual: failure.actual }),
              }),
        ),
      ),
  });
