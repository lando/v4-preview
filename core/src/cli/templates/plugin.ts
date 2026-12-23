import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { PLUGIN_SCAFFOLD_VARIANTS, planPluginScaffold } from "@lando/engine/operations/plugin-scaffold";
import type { BatchCheckpoint, BatchJournal } from "@lando/managed-file/batch";
import { type TemplateScopes, invalidManifest } from "@lando/scaffold/template";
import { mapFailures, orDieWithRole } from "@lando/sdk/command-result";
import { PluginAuthoringError, TemplateConflictError, causeMessage } from "@lando/sdk/errors";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Schema } from "effect";
import {
  type AuthoringKitSource,
  authoringManifestPins,
  loadAuthoringKitSource,
  preparePluginAuthoring,
  sdkVendorFileName,
} from "../../plugins/authoring-kit";
import { witnessOf, witnessUnchanged } from "../../plugins/authoring-kit/exclusive";
import type { AuthoringKitPayload } from "../../plugins/authoring-kit/plan";
import { readTarballSdkIdentity } from "../../plugins/authoring-kit/sdk-package";
import { authoringEvidence, measureAuthoring } from "./authoring-evidence";
import {
  type Output,
  checkDestination,
  checkOutput,
  checkOutputPath,
  conflict,
  inspectDestination,
  publishInPlace,
  templateBatchRequest,
  templateBatches,
  withTemplateMutation,
} from "./files";
import { checkDistinctOutputs } from "./plan";

const PluginAnswers = Schema.Struct({
  package: Schema.String,
  variant: Schema.Literals(PLUGIN_SCAFFOLD_VARIANTS),
  cspace: Schema.String,
  description: Schema.String,
});

const attempt = <A>(root: string, action: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause: unknown) =>
      cause instanceof PluginAuthoringError
        ? cause
        : new PluginAuthoringError({
            pluginRoot: root,
            message: `Unable to ${action}: ${causeMessage(cause)}`,
            remediation: "Check the plugin authoring kit and destination, then rerun lando create plugin.",
          }),
  });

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
  verifyOutput: typeof checkOutput = checkOutput,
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
  for (const output of outputs) yield* verifyOutput(root, output.path);
  return {
    outputs,
    // Reuse the exact payload that supplied the archive in the plan.
    source: { ...source, plan: { descriptor, payload: async () => payload } },
  };
});

type PluginFiles = Effect.Success<ReturnType<typeof planPluginFiles>>;

/** A preliminary retry admission; the exact journal is checked under the mutation lock. */
export const hasPendingPluginPublication = Effect.fnUntraced(function* (root: string) {
  const batches = yield* templateBatches();
  const journal = yield* batches.readJournal(root);
  return (
    journal?.state === "committing" &&
    journal.entries.some(({ path }) => slash(path).startsWith("node_modules/"))
  );
});

const slash = (path: string) => path.replaceAll("\\", "/");

const readKit = async (stage: string): Promise<readonly Output[]> => {
  const outputs: Output[] = [];
  const walk = async (parent: string) => {
    const directory = join(stage, parent);
    if ((await realpath(directory)) !== directory) throw new Error("The authoring kit stage was redirected.");
    const names = (await readdir(directory)).sort();
    const readEntry = async (name: string) => {
      const path = posix.join(parent, name);
      const target = join(stage, path);
      const info = await lstat(target);
      if (info.isDirectory()) return { kind: "directory", path } as const;
      if (!info.isFile()) throw new Error(`The staged dependency is not an ordinary file: ${path}`);
      return {
        kind: "file",
        output: {
          path,
          content: await readFile(target),
          action: "copy",
          mode: process.platform !== "win32" && (info.mode & 0o111) !== 0 ? 0o755 : 0o644,
        },
      } as const;
    };
    for (let offset = 0; offset < names.length; offset += 16) {
      // Keep the sorted walk and drain reads before a failed stage can be removed.
      const entries = await Promise.allSettled(names.slice(offset, offset + 16).map(readEntry));
      for (const entry of entries) {
        if (entry.status === "rejected") throw entry.reason;
        if (entry.value.kind === "directory") await walk(entry.value.path);
        else outputs.push(entry.value.output);
      }
    }
  };
  await walk("node_modules");
  return outputs;
};

/** Prepare the existing offline kit in a private temporary project. No stage or
 * ignored dependency is written to the destination before the batch has durable intent. */
const prepareKitFiles = Effect.fn("Template.preparePluginKit")(function* (root: string, plan: PluginFiles) {
  const access = yield* PrivateFileAccessService;
  const stage = yield* Effect.acquireRelease(
    attempt(root, "create the private plugin authoring stage", async () => {
      const path = await mkdtemp(join(await realpath(tmpdir()), "lando-plugin-scaffold-"));
      const witness = await witnessOf(path, "dir");
      if (witness === undefined || witness.ino === 0n) throw new Error("The plugin scaffold stage changed.");
      try {
        if (process.platform === "win32") await access.enforce(path, "directory");
        await access.verify(path, "directory");
      } catch (cause) {
        if (witnessUnchanged(witness, await witnessOf(path, "dir"))) await rm(path, { recursive: true });
        throw cause;
      }
      return { path, witness };
    }),
    (stage) =>
      attempt(root, "remove the private plugin authoring stage", async () => {
        if (!witnessUnchanged(stage.witness, await witnessOf(stage.path, "dir")))
          throw new Error("The plugin scaffold stage changed; Lando will not remove it.");
        await rm(stage.path, { recursive: true });
      }).pipe(orDieWithRole("cleanup")),
  );
  yield* Effect.uninterruptible(
    attempt(root, "prepare the authoring kit inputs", async () => {
      for (const output of plan.outputs) {
        if (output.path !== "package.json" && !output.path.startsWith("vendor/")) continue;
        const target = join(stage.path, output.path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, output.content, { flag: "wx" });
      }
    }),
  );
  yield* measureAuthoring(
    "kit-materialization",
    preparePluginAuthoring(stage.path, { source: plan.source }),
  ).pipe(
    mapFailures(
      (failure) =>
        new PluginAuthoringError({
          pluginRoot: root,
          message: failure.message.replaceAll(stage.path, root),
          remediation: `${failure.remediation.replaceAll(stage.path, root)} Rerun lando create plugin.`,
          ...(failure.packageName === undefined ? {} : { packageName: failure.packageName }),
          ...(failure.expected === undefined ? {} : { expected: failure.expected }),
          ...(failure.actual === undefined ? {} : { actual: failure.actual }),
        }),
    ),
  );
  const files = yield* measureAuthoring(
    "kit-readback",
    attempt(root, "read the prepared authoring kit", async () => {
      if (!witnessUnchanged(stage.witness, await witnessOf(stage.path, "dir")))
        throw new Error("The plugin scaffold stage changed.");
      return readKit(stage.path);
    }),
  );
  yield* authoringEvidence({ phase: "kit-readback", kind: "count", count: files.length });
  for (const file of files) yield* checkOutputPath(root, file.path);
  return files;
});

const pendingConflict = (root: string, path = root) =>
  new TemplateConflictError({
    path,
    message: `Cannot prove that the unfinished plugin publication owns ${path}.`,
    remediation:
      "Preserve the existing files and managed-file journal. Retry with the same answers and authoring kit, or choose another empty destination.",
  });

/** After matching the journal to the exact create plan, refuse competing entries.
 * The batch recovery itself verifies target bytes, modes and private stages. */
const verifyPluginDestination = Effect.fnUntraced(function* (root: string, journal: BatchJournal) {
  const directories = new Set(journal.directoryPolicy.map(({ path }) => slash(path)));
  const files = new Map(journal.entries.map((entry) => [slash(entry.path), entry]));
  const unexpected = yield* attempt(root, "inspect the interrupted plugin publication", async () => {
    const walk = async (parent: string): Promise<string | undefined> => {
      for (const name of await readdir(join(root, parent))) {
        const path = posix.join(parent, name);
        const info = await lstat(join(root, path));
        if (info.isDirectory() && directories.has(path)) {
          const unexpected = await walk(path);
          if (unexpected !== undefined) return unexpected;
        } else {
          const entry = files.get(path);
          if (!info.isFile() || entry?.stageFile === undefined) return path;
          // A still-staged create proves ownership only through its linked inode,
          // not matching bytes (including an ambiguous cross-device receipt).
          const staged = await witnessOf(join(journal.stagingDir, entry.stageFile));
          if (staged !== undefined && !witnessUnchanged(staged, await witnessOf(join(root, path))))
            return path;
        }
      }
      return undefined;
    };
    return walk("");
  });
  if (unexpected !== undefined) return yield* pendingConflict(root, join(root, unexpected));
});

/** Publish authored files and prepared offline dependencies in one recoverable create batch. */
export const publishPluginFiles = (
  root: string,
  plan: PluginFiles,
  checkpoint?: (point: BatchCheckpoint, index: number) => Effect.Effect<void, unknown>,
) =>
  withTemplateMutation(
    root,
    Effect.gen(function* () {
      const batches = yield* templateBatches(checkpoint, "node_modules");
      const status = yield* inspectDestination(root);
      const destinationWitness = yield* attempt(root, "inspect the plugin destination", () =>
        witnessOf(root, "dir"),
      );
      if ((status === "missing") !== (destinationWitness === undefined) || destinationWitness?.ino === 0n)
        return yield* conflict(root);
      const journal = status === "missing" ? null : yield* batches.readJournal(root);
      if (status === "occupied" && journal?.state !== "committing") return yield* conflict(root);
      const kit = yield* Effect.scoped(prepareKitFiles(root, plan));
      const current = yield* attempt(root, "recheck the plugin destination", () => witnessOf(root, "dir"));
      if (
        destinationWitness === undefined
          ? current !== undefined
          : !witnessUnchanged(destinationWitness, current)
      )
        return yield* conflict(root);
      const outputs = [...plan.outputs, ...kit];
      yield* checkDistinctOutputs(outputs.map(({ path }) => path));
      const request = templateBatchRequest(root, outputs);
      if (journal !== null) {
        if (!(yield* batches.matchesEmptyCreate(journal, request))) return yield* pendingConflict(root);
        if (status === "empty" && destinationWitness !== undefined && journal.state === "committing") {
          // An earlier restart may have removed the stage but left its journal.
          yield* Effect.scoped(batches.restartEmptyCreate(request, destinationWitness));
        } else {
          yield* verifyPluginDestination(root, journal);
          yield* Effect.scoped(batches.recover(root, { id: journal.id, state: journal.state }));
          if (journal.state === "committing") return { recovered: true as const };
        }
      }
      yield* publishInPlace(request, yield* checkDestination(root), batches, status === "missing");
      return { recovered: false as const };
    }),
  ).pipe(
    mapFailures((error) =>
      error._tag === "ManagedFileTransactionError" &&
      error.phase === "cleanup" &&
      error.reason === "pending-transaction"
        ? pendingConflict(root)
        : error,
    ),
  );
