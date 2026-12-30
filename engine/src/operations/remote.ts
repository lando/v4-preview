import { hasCapturedLandofile } from "@lando/landofile/app-resolution";
import { discoveryCwd } from "@lando/landofile/operation-discovery";
import type { PullAppError, RemoteSyncError } from "@lando/sdk/app";
import { RemoteDatasetUnsupportedError, RemoteProtectedEnvError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  AppRemoteEntry,
  type AppRemoteMutationResult,
  type DataEndpoint,
  type DatasetKind,
  type LandofileShape,
  type RemoteConfig as RemoteConfigType,
  RemoteEnvironment,
  type RemoteEnvironment as RemoteEnvironmentType,
  type RemoteTestResult,
  SyncResult,
  type SyncResult as SyncResultType,
  type VolumeRef,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  DataMover,
  Dataset,
  LandofileService,
  type RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { type RemoteSyncConfirmation, refuseRemoteSync } from "../app/remote-confirmation.ts";
import {
  type ResolvedAppTarget,
  loadUserLandofileAt,
  reloadAppliedTargetAsDesired,
} from "../landofile/app-resolution.ts";
import { requireLoadedProjectEnvironment } from "../project-approval/plan-exposure.ts";
import { registerResolvedLandofileRedaction } from "../services/app-plan-redaction.ts";
import {
  chooseRemote,
  outputRedactor,
  redactEnvironments,
  remoteEntries,
  resolveRemoteSource,
  syncEnvironment,
} from "./remote-selection.ts";
import { writeRemote } from "./remote-write.ts";

export const RemoteListResultSchema = Schema.Array(AppRemoteEntry);
export const RemoteEnvListResultSchema = Schema.Array(RemoteEnvironment);

export interface RemoteSyncOptions {
  readonly cwd?: string;
  readonly remote?: string;
  readonly env?: string;
  readonly only?: ReadonlyArray<string>;
  readonly noSnapshot?: boolean;
  readonly force?: boolean;
  readonly yes?: boolean;
  /** Never ask. It is not consent: without `yes` the sync is refused. */
  readonly noInteractive?: boolean;
}

export interface RemoteListOptions {
  readonly cwd?: string;
  readonly remote?: string;
}

export interface RemoteAddOptions {
  readonly cwd?: string;
  readonly name: string;
  readonly config: RemoteConfigType;
}

export interface RemoteRemoveOptions {
  readonly cwd?: string;
  readonly name: string;
}

export interface RemoteTestOptions {
  readonly cwd?: string;
  readonly remote?: string;
  readonly env?: string;
}

export interface RemoteEnvListOptions extends RemoteTestOptions {}
export interface RemoteSetupOptions extends RemoteTestOptions {
  readonly force?: boolean;
}

type RemoteSyncServices = LandofileService | RuntimeProviderRegistry | AppPlanner;
export type RemoteSyncCommandError = PullAppError;

const redactConfig = (config: RemoteConfigType) =>
  outputRedactor("secrets").pipe(Effect.map((redactor) => redactor.redactValue(config) as RemoteConfigType));

const redactEntry = (entry: AppRemoteEntry) =>
  redactConfig(entry.config).pipe(Effect.map((config) => ({ ...entry, config })));

const redactMutationResult = (result: AppRemoteMutationResult) =>
  redactConfig(result.config).pipe(Effect.map((config) => ({ ...result, config })));

const redactSyncResult = (result: SyncResultType) =>
  outputRedactor("telemetry").pipe(Effect.map((redactor) => redactor.redactValue(result) as SyncResultType));

const loadRemoteLandofile = Effect.fnUntraced(function* (cwd?: string, target?: ResolvedAppTarget) {
  const loaded =
    target && hasCapturedLandofile(target)
      ? target.landofile
      : yield* loadUserLandofileAt(yield* LandofileService, target?.root ?? cwd ?? (yield* discoveryCwd()));
  yield* registerResolvedLandofileRedaction(loaded);
  return loaded;
});

const syncSnapshot = Effect.fnUntraced(function* (options: RemoteSyncOptions, target?: ResolvedAppTarget) {
  const desired =
    target?.phase === "applied"
      ? yield* reloadAppliedTargetAsDesired(target, { capabilities: "available", purpose: "existing" })
      : target;
  const snapshot = yield* loadRemoteLandofile(options.cwd, desired);
  const entry = yield* chooseRemote(snapshot.document, options.remote);
  yield* requireLoadedProjectEnvironment(snapshot);
  const resolvePlan =
    desired && hasCapturedLandofile(desired)
      ? Effect.succeed(desired.plan)
      : AppPlanner.use((planner) => planner.plan(snapshot, { purpose: "existing" }));
  return { document: snapshot.document, entry, resolvePlan };
});

const validDatasetKinds = [
  "database",
  "files",
  "config",
  "blob",
] as const satisfies ReadonlyArray<DatasetKind>;

const isDatasetKind = (kind: string): kind is DatasetKind => validDatasetKinds.includes(kind as DatasetKind);

const datasetKinds = Effect.fnUntraced(function* (
  sourceDatasets: ReadonlyArray<DatasetKind>,
  requested: ReadonlyArray<string> | undefined,
): Effect.fn.Return<ReadonlyArray<DatasetKind>, RemoteDatasetUnsupportedError> {
  if (requested === undefined) return sourceDatasets;
  if (requested.length === 0) {
    return yield* Effect.fail(
      new RemoteDatasetUnsupportedError({
        message: "No dataset kinds were selected.",
        remediation: "Pass at least one dataset kind with --only, such as --only=database.",
      }),
    );
  }

  const selected: DatasetKind[] = [];
  for (const kind of requested) {
    if (!isDatasetKind(kind)) {
      return yield* Effect.fail(
        new RemoteDatasetUnsupportedError({
          message: `Unsupported dataset kind ${kind}.`,
          dataset: kind,
          remediation: `Use one of: ${validDatasetKinds.join(", ")}.`,
        }),
      );
    }
    if (!sourceDatasets.includes(kind)) {
      return yield* Effect.fail(
        new RemoteDatasetUnsupportedError({
          message: `RemoteSource does not support dataset kind ${kind}.`,
          dataset: kind,
          remediation: `Choose a dataset kind this remote supports, or install a RemoteSource that handles ${kind}.`,
        }),
      );
    }
    if (!selected.includes(kind)) selected.push(kind);
  }
  return selected;
});

const missingDataset = (kind?: DatasetKind): RemoteDatasetUnsupportedError =>
  new RemoteDatasetUnsupportedError({
    message:
      kind === undefined
        ? "No Dataset is installed for remote sync."
        : `No Dataset is installed for dataset kind ${kind}.`,
    ...(kind === undefined ? {} : { dataset: kind }),
    remediation: "Install a Dataset plugin for the requested kind, then rerun the command.",
  });

const datasetContext = (plan: AppPlanBase, kind: DatasetKind, landofile: typeof LandofileShape.Type) => ({
  app: plan.id,
  plan,
  ...(landofile.sync?.[kind]?.service === undefined ? {} : { service: landofile.sync[kind].service }),
  ...(landofile.sync?.[kind] === undefined ? {} : { binding: landofile.sync[kind] }),
});

const confirmOverwrite = Effect.fnUntraced(function* (
  sync: {
    readonly direction: "pull" | "push";
    readonly remote: string;
    readonly env: string;
    readonly kinds: ReadonlyArray<DatasetKind>;
  },
  options: RemoteSyncOptions,
  confirm: RemoteSyncConfirmation | undefined,
) {
  if (options.yes === true) return;
  const redactor = yield* outputRedactor("secrets");
  const target = redactor.redactString(`${sync.remote}@${sync.env}`);
  const kinds = new Intl.ListFormat("en").format(sync.kinds);
  const question =
    sync.direction === "pull"
      ? {
          commandId: "app:pull" as const,
          message: `Overwrite this app's local ${kinds} with data from ${target}?${
            options.noSnapshot === true ? " No safety snapshot will be taken." : ""
          }`,
          steps: sync.kinds.map((kind) => `Overwrite local ${kind} with data from ${target}.`),
        }
      : {
          commandId: "app:push" as const,
          message: `Overwrite ${kinds} on ${target} with this app's local data?`,
          steps: sync.kinds.map((kind) => `Overwrite ${kind} on ${target} with local data.`),
        };
  if (options.noInteractive === true || confirm === undefined)
    return yield* refuseRemoteSync(question, "non-interactive");
  yield* confirm(question);
});

const snapshotBeforeApply = Effect.fnUntraced(function* (
  store: VolumeRef | null,
  options: RemoteSyncOptions,
) {
  if (store === null || options.noSnapshot === true) return undefined;
  const dataMover = yield* Effect.serviceOption(DataMover);
  if (dataMover._tag === "None") return undefined;
  return yield* Effect.scoped(dataMover.value.snapshot(store));
});

export const appRemoteList = Effect.fn("AppOperation.remoteList")(function* (
  options: RemoteListOptions = {},
  target?: ResolvedAppTarget,
) {
  const loaded = yield* loadRemoteLandofile(options.cwd, target);
  const entries = remoteEntries(loaded.document);
  return yield* Effect.forEach(
    options.remote === undefined ? entries : entries.filter((entry) => entry.name === options.remote),
    redactEntry,
  );
});

export const appRemoteAdd = Effect.fn("AppOperation.remoteAdd")(function* (options: RemoteAddOptions) {
  return yield* redactMutationResult(yield* writeRemote({ ...options, verb: "set" }));
});

export const appRemoteRemove = Effect.fn("AppOperation.remoteRemove")(function* (
  options: RemoteRemoveOptions,
) {
  return yield* redactMutationResult(yield* writeRemote({ ...options, verb: "unset" }));
});

export const appRemoteEnvList = Effect.fn("AppOperation.remoteEnvList")(function* (
  options: RemoteEnvListOptions = {},
  target?: ResolvedAppTarget,
): Effect.fn.Return<ReadonlyArray<RemoteEnvironmentType>, RemoteSyncError, LandofileService> {
  const loaded = yield* loadRemoteLandofile(options.cwd, target);
  const entry = yield* chooseRemote(loaded.document, options.remote);
  yield* requireLoadedProjectEnvironment(loaded);
  const source = yield* resolveRemoteSource(entry);
  return yield* redactEnvironments(yield* source.listEnvironments(entry.config));
});

export const appRemoteTest = Effect.fn("AppOperation.remoteTest")(function* (
  options: RemoteTestOptions = {},
  target?: ResolvedAppTarget,
): Effect.fn.Return<RemoteTestResult, RemoteSyncError, LandofileService> {
  const loaded = yield* loadRemoteLandofile(options.cwd, target);
  const entry = yield* chooseRemote(loaded.document, options.remote);
  yield* requireLoadedProjectEnvironment(loaded);
  const source = yield* resolveRemoteSource(entry);
  const redactor = yield* outputRedactor("secrets");
  if (source.test !== undefined) {
    const result = yield* source.test(entry.config, options.env);
    return {
      ok: result.ok,
      ...(result.env === undefined ? {} : { env: redactor.redactString(result.env) }),
      ...(result.message === undefined ? {} : { message: redactor.redactString(result.message) }),
      ...(result.remediation === undefined ? {} : { remediation: redactor.redactString(result.remediation) }),
    };
  }
  const environments = yield* source.listEnvironments(entry.config);
  const env =
    options.env ?? environments.find((candidate) => candidate.default === true)?.id ?? environments[0]?.id;
  return {
    ok: env !== undefined,
    ...(env === undefined ? {} : { env: redactor.redactString(env) }),
    message: "RemoteSource resolved.",
  };
});

export const appRemoteSetup = Effect.fn("AppOperation.remoteSetup")(function* (
  options: RemoteSetupOptions = {},
  target?: ResolvedAppTarget,
) {
  return yield* appRemoteTest(options, target);
});

export const appPull = Effect.fn("AppOperation.pull")(function* (
  options: RemoteSyncOptions = {},
  target?: ResolvedAppTarget,
  confirm?: RemoteSyncConfirmation,
): Effect.fn.Return<SyncResultType, RemoteSyncCommandError, RemoteSyncServices> {
  const { document, entry, resolvePlan } = yield* syncSnapshot(options, target);
  const source = yield* resolveRemoteSource(entry);
  const env = options.env?.trim() || (yield* syncEnvironment("pull", entry, source));
  const dataset = yield* Effect.serviceOption(Dataset);
  if (dataset._tag === "None") return yield* Effect.fail(missingDataset());
  const kinds = yield* datasetKinds(source.capabilities.datasets, options.only);
  const missingKind = kinds.find((kind) => kind !== dataset.value.kind);
  if (missingKind !== undefined) return yield* Effect.fail(missingDataset(missingKind));
  const plan = yield* resolvePlan;
  const artifacts: DataEndpoint[] = [];
  const snapshots = [];
  let changed = false;
  yield* confirmOverwrite({ direction: "pull", remote: entry.name, env, kinds }, options, confirm);
  for (const kind of kinds) {
    const locator = yield* source.resolve(entry.config, env, kind);
    const artifact = yield* Effect.scoped(
      source.fetch(locator, options.force === undefined ? {} : { force: options.force }),
    );
    artifacts.push(artifact);
    const ctx = datasetContext(plan, kind, document);
    const localStore = yield* dataset.value.localStore(ctx);
    const snapshot = yield* snapshotBeforeApply(localStore, options);
    if (snapshot !== undefined) snapshots.push(snapshot);
    const applied = yield* Effect.scoped(
      dataset.value.apply(ctx, artifact, {
        ...(options.force === undefined ? {} : { force: options.force }),
        snapshot: options.noSnapshot !== true,
      }),
    );
    changed = changed || applied.changed;
  }
  return yield* redactSyncResult({
    direction: "pull",
    remote: entry.name,
    env,
    datasets: kinds,
    changed,
    artifacts,
    snapshots,
  });
});

export const appPush = Effect.fn("AppOperation.push")(function* (
  options: RemoteSyncOptions = {},
  target?: ResolvedAppTarget,
  confirm?: RemoteSyncConfirmation,
): Effect.fn.Return<SyncResultType, RemoteSyncCommandError, RemoteSyncServices> {
  const { document, entry, resolvePlan } = yield* syncSnapshot(options, target);
  const source = yield* resolveRemoteSource(entry);
  if (!source.capabilities.push) {
    return yield* Effect.fail(
      new RemoteDatasetUnsupportedError({
        message: "RemoteSource does not support push.",
        remote: entry.name,
        remediation: "Use a RemoteSource that advertises push, or pull instead of push.",
      }),
    );
  }
  const env = options.env?.trim() || (yield* syncEnvironment("push", entry, source));
  const dataset = yield* Effect.serviceOption(Dataset);
  if (dataset._tag === "None") return yield* Effect.fail(missingDataset());
  const kinds = yield* datasetKinds(source.capabilities.datasets, options.only);
  const missingKind = kinds.find((kind) => kind !== dataset.value.kind);
  if (missingKind !== undefined) return yield* Effect.fail(missingDataset(missingKind));
  if (source.capabilities.protectedByDefault?.includes(env) === true && options.force !== true) {
    return yield* Effect.fail(
      new RemoteProtectedEnvError({
        message: `Environment ${env} is protected and requires --force before push.`,
        remote: entry.name,
        env,
        remediation: "Re-run with --force only after verifying the remote target.",
      }),
    );
  }
  const plan = yield* resolvePlan;
  const artifacts: DataEndpoint[] = [];
  yield* confirmOverwrite({ direction: "push", remote: entry.name, env, kinds }, options, confirm);
  for (const kind of kinds) {
    const ctx = datasetContext(plan, kind, document);
    const artifact = yield* Effect.scoped(dataset.value.capture(ctx));
    artifacts.push(artifact);
    const locator = yield* source.resolve(entry.config, env, kind);
    yield* Effect.scoped(
      source.send(locator, artifact, {
        ...(options.force === undefined ? {} : { force: options.force }),
        protectedEnvConfirmed: options.force === true,
      }),
    );
  }
  return yield* redactSyncResult({
    direction: "push",
    remote: entry.name,
    env,
    datasets: kinds,
    changed: artifacts.length > 0,
    artifacts,
  });
});

export const appRemote = {
  list: appRemoteList,
  add: appRemoteAdd,
  remove: appRemoteRemove,
  test: appRemoteTest,
  setup: appRemoteSetup,
  env: { list: appRemoteEnvList },
} as const;

export { SyncResult };
