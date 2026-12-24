import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { appRootFingerprint, privateMountsContainerDir } from "@lando/paths";
import { sha256Hex } from "@lando/sdk/digest";
import { AbsolutePath, ServiceName, appIdentityKey } from "@lando/sdk/schema";
import { type LandoPaths, StateStore } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { writeAppCommandCache } from "../../src/cache/command-index-writer.ts";
import { appPlanCachePath } from "../../src/cache/paths.ts";
import { recordCredentialConvergence } from "../../src/lifecycle/credential-convergence-failures.ts";
import { serviceCertificatePaths } from "../../src/lifecycle/service-certificate-paths.ts";
import { PLUGIN_COMMAND_INPUTS_NAMESPACE } from "../../src/plugins/plugin-package-root.ts";
import { BuildOwner, openAppBuildResults, recordBuildResult } from "../../src/services/build-results.ts";
import { makeBuildTranscriptPath } from "../../src/services/build-transcript.ts";
import { appendShellHistory } from "../../src/services/host-shell-history.ts";
import { spawnDetachedWorker } from "../../src/subsystems/detached-worker/process.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";

const filesUnder = async (dir: string): Promise<ReadonlyArray<string>> =>
  (await readdir(dir, { withFileTypes: true, recursive: true }).catch(() => [])).map((entry) =>
    join(entry.parentPath, entry.name),
  );

/** Every path under Lando's data and cache roots that names `root` or `id`, by location or by content. */
export const tracesOf = async (
  paths: LandoPaths,
  root: string,
  id?: string,
): Promise<ReadonlyArray<string>> => {
  const needles = [
    appIdentityKey("owner", root),
    appRootFingerprint(root),
    root,
    ...(id === undefined ? [] : [id]),
  ];
  const files = [
    ...new Set(
      (await Promise.all([paths.roots.userDataRoot, paths.roots.userCacheRoot].map(filesUnder))).flat(),
    ),
  ];
  const named = await Promise.all(
    files.map(async (path) => {
      const content = await readFile(path, "latin1").catch(() => "");
      return needles.some((needle) => path.includes(needle) || content.includes(needle)) ? [path] : [];
    }),
  );
  return named.flat().sort();
};

export interface TracedApp {
  readonly name: string;
  readonly root: string;
  /** Only a user app has a command cache; its Landofile is written to an existing folder. */
  readonly landofile?: boolean;
  /** Defaults to the app root; scratch builds are kept by scratch id. */
  readonly buildOwner?: BuildOwner;
}

/** The records an app folder keeps through a destroy. */
export const keptWithFolder = (paths: LandoPaths, { name, root }: TracedApp) => ({
  plan: appPlanCachePath(paths.roots.userCacheRoot, name, root),
  history: paths.shellHistoryFile(name, root),
  log: join(paths.logsDir, `host-proxy-worker-${name}-${appRootFingerprint(root)}.log`),
  // What the commands of a plugin inside the app folder accept, as shell completion stores it.
  pluginInputs: join(
    paths.roots.userCacheRoot,
    PLUGIN_COMMAND_INPUTS_NAMESPACE,
    `${sha256Hex(join(root, ".lando", "plugins", "deploy"))}.json`,
  ),
  managedFiles: join(dirname(paths.managedFileLedger(`${basename(root)}-${sha256Hex(root)}`)), "generation"),
});

const write = async (path: string, content: string): Promise<void> => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
};

/**
 * Leaves every host-side record an app can create, except the include root record: only
 * `meta:sources:gc` may remove that one. Records with a writer reachable from here go
 * through it, so a moved or renamed location still leaves a trace; the rest sit where their path
 * helper puts them. Returns the paths, one per kind of record.
 */
export const seedAppRecords = Effect.fnUntraced(function* (paths: LandoPaths, app: TracedApp) {
  const { name } = app;
  const root = AbsolutePath.make(app.root);
  const store = yield* StateStore;
  const ownerKey = appIdentityKey("owner", root);
  const service = ServiceName.make("web");
  const kept = keptWithFolder(paths, app);
  const certificate = serviceCertificatePaths(paths.certsDir, ownerKey, "web").certPath;
  const copy = join(privateMountsContainerDir(paths.roots.userDataRoot, ownerKey, "lando", "web"), "copy");
  const owner = app.buildOwner ?? BuildOwner.root(root);
  const transcript = makeBuildTranscriptPath({
    owner,
    userDataRoot: paths.roots.userDataRoot,
    phase: "app",
    serviceName: "web",
    buildKey: "key",
  });
  // A stopped app keeps its container-facing directory without a worker record.
  const runDirectory = join(paths.hostProxyRunDir(name, root), "container", ".generation");
  yield* Effect.promise(async () => {
    for (const path of [certificate, copy, transcript, runDirectory, kept.plan, kept.managedFiles])
      await write(path, root);
    await write(
      kept.pluginInputs,
      JSON.stringify({ version: 1, data: { root: join(root, ".lando", "plugins", "deploy") } }),
    );
    await appendShellHistory(kept.history, "wp plugin list", 10, ownerOnlyFileAccess);
    const worker = await spawnDetachedWorker(
      {
        argv: [process.execPath, "-e", "console.error('worker started')"],
        app: { id: name, root },
        logsDir: paths.logsDir,
        privateFileAccess: ownerOnlyFileAccess,
      },
      { readySchema: Schema.Void, logLabel: "host-proxy" },
    );
    await worker.terminate();
  });
  yield* recordCredentialConvergence(store, ownerKey, [{ service, outcome: "failed" }], [service]);
  const results = yield* openAppBuildResults(store, owner);
  yield* recordBuildResult(results, {
    phase: "app",
    step: "web:app:install",
    buildKey: "key",
    service,
    outcome: "complete",
    durationMs: 1,
    transcriptPath: transcript,
  });
  let commands: string | undefined;
  if (app.landofile === true) {
    yield* Effect.promise(() => write(join(root, ".lando.yml"), `name: ${name}\nruntime: 4\n`));
    commands = yield* writeAppCommandCache({
      cacheRoot: paths.roots.userCacheRoot,
      env: {},
      cwd: root,
      landofile: { name },
      entries: [],
    });
    // The teardown harness has no Landofile service, so a present folder must hold no Landofile.
    yield* Effect.promise(() => rm(join(root, ".lando.yml")));
    if (commands === undefined) throw new Error("Expected the command cache to be written");
  }
  return {
    ...kept,
    certificate,
    copy,
    transcript,
    runDirectory,
    results: results.path,
    ...(commands === undefined ? {} : { commands }),
  };
});
