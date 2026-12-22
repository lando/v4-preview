import { dirname } from "node:path";
import { discoveryCwd } from "@lando/landofile/operation-discovery";
import { parseLandofile } from "@lando/landofile/parser";
import { findDiscoveredLandofilePath } from "@lando/landofile/service";
import { RedactionService, createStandaloneRedactor } from "@lando/redaction/service";
import type { AppPlanResolutionError, PullAppError, PushAppError, RemoteSyncError } from "@lando/sdk/app";
import {
  type LandofileFormConflictError,
  type LandofileNotFoundError,
  LandofileParseError,
  RemoteDatasetUnsupportedError,
  RemoteError,
  RemoteProtectedEnvError,
  RemoteProviderUnavailableError,
  causeMessage,
} from "@lando/sdk/errors";
import { emitLandofileYaml, isLandofileOverride, isPlainRecord } from "@lando/sdk/landofile";
import {
  type AppPlanBase,
  AppRemoteEntry,
  type AppRemoteMutationResult,
  type DataEndpoint,
  type DatasetKind,
  LandofileShape,
  type LoadScopedLandofile,
  type RemoteConfig as RemoteConfigType,
  RemoteEnvironment,
  type RemoteEnvironment as RemoteEnvironmentType,
  type RemoteTestResult,
  SyncResult,
  type SyncResult as SyncResultType,
  type VolumeRef,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import type { RedactionProfile } from "@lando/sdk/secrets";
import {
  AppPlanner,
  DataMover,
  Dataset,
  LandofileService,
  RemoteSource,
  type RemoteSourceShape,
  type RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { type ResolvedAppTarget, loadUserLandofileAt } from "../landofile/app-resolution.ts";
import { registerResolvedLandofileRedaction } from "../services/app-plan-redaction.ts";
import { resolveScopedHostEnv } from "../services/host-execution-context.ts";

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
  readonly noInteractive?: boolean;
}

type RemoteSyncConfirmation = (message: string) => Effect.Effect<boolean | undefined, RemoteSyncError>;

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

export type RemoteSyncCommandError = RemoteSyncError | AppPlanResolutionError;

type RemoteSyncServices = LandofileService | RuntimeProviderRegistry | AppPlanner;

interface LoadedRemoteLandofile {
  readonly file: string;
  readonly root: string;
  readonly landofile: typeof LandofileShape.Type;
  readonly authored: Record<string, unknown>;
}

const decodeLandofile = Schema.decodeUnknownResult(LandofileShape);

const unavailable = (requested?: string): RemoteProviderUnavailableError =>
  new RemoteProviderUnavailableError({
    message:
      requested === undefined
        ? "No RemoteSource is installed."
        : `No RemoteSource is installed for ${requested}.`,
    ...(requested === undefined ? {} : { requested }),
    installOptions: [
      "lando plugin:add <remote-source-plugin>",
      "lando setup --provider=<provider-with-remotes>",
    ],
    remediation: "Install a RemoteSource plugin for this remote, then rerun the command.",
  });

const outputRedactor = Effect.fnUntraced(function* (profile: RedactionProfile) {
  const service = yield* Effect.serviceOption(RedactionService);
  const options = { sourceEnv: yield* resolveScopedHostEnv(process.env) };
  return service._tag === "Some"
    ? yield* service.value.forProfile(profile, options)
    : createStandaloneRedactor(profile, options);
});

const redactConfig = (config: RemoteConfigType) =>
  outputRedactor("secrets").pipe(Effect.map((redactor) => redactor.redactValue(config) as RemoteConfigType));

const redactEntry = (entry: AppRemoteEntry) =>
  redactConfig(entry.config).pipe(Effect.map((config) => ({ ...entry, config })));

const redactMutationResult = (result: AppRemoteMutationResult) =>
  redactConfig(result.config).pipe(Effect.map((config) => ({ ...result, config })));

const redactSyncResult = (result: SyncResultType) =>
  outputRedactor("telemetry").pipe(Effect.map((redactor) => redactor.redactValue(result) as SyncResultType));

const loadMutationLandofile = Effect.fnUntraced(function* (
  cwd?: string,
  mutation?: string,
): Effect.fn.Return<
  LoadedRemoteLandofile,
  LandofileNotFoundError | LandofileParseError | LandofileFormConflictError
> {
  const { filePath: file } = yield* findDiscoveredLandofilePath(cwd);
  const root = dirname(file);
  const content = yield* Effect.tryPromise({
    try: () => Bun.file(file).text(),
    catch: (cause) =>
      new LandofileParseError({
        message: `Could not read ${file}: ${causeMessage(cause)}`,
        filePath: file,
        line: undefined,
        column: undefined,
        remediation: `Ensure ${file} exists and is readable.`,
        cause,
      }),
  });
  const parsed = yield* parseLandofile({ file, content, cwd: root });
  const { variants, ...base } = parsed;
  // Only a static edit can ignore selection. Never let a sync silently
  // choose a base remote when the file contains conditional overrides.
  const decoded = decodeLandofile(mutation === undefined ? parsed : base, {
    onExcessProperty: "error",
    errors: "all",
  });
  if (decoded._tag === "Failure") {
    return yield* Effect.fail(
      new LandofileParseError({
        message: `Landofile ${file} is not valid: ${String(decoded.failure)}`,
        filePath: file,
        line: undefined,
        column: undefined,
        remediation: `Correct the schema and field values in ${file} so the Landofile decodes successfully.`,
        cause: decoded.failure,
      }),
    );
  }
  if (
    mutation !== undefined &&
    !Object.hasOwn(decoded.success.remotes ?? {}, mutation) &&
    Array.isArray(variants)
  ) {
    for (const [index, entry] of variants.entries()) {
      if (!isPlainRecord(entry) || !isPlainRecord(entry.config)) continue;
      const raw = entry.config.remotes;
      const remotes = isLandofileOverride(raw) ? raw.value : raw;
      if (!isPlainRecord(remotes) || !Object.hasOwn(remotes, mutation)) continue;
      const selector = formatValidationIssuePath(["variants", index, "config", "remotes", mutation]);
      return yield* new LandofileParseError({
        filePath: file,
        line: undefined,
        column: undefined,
        message: `Remote ${mutation} is defined only inside a variant, not under top-level remotes.`,
        remediation: `Edit \`${selector}\` directly in ${file}.`,
      });
    }
  }
  return { file, root, landofile: decoded.success, authored: parsed };
});

const writeLandofile = (file: string, landofile: Record<string, unknown>) =>
  Effect.tryPromise({
    try: () => Bun.write(file, emitLandofileYaml(landofile)),
    catch: (cause) =>
      new LandofileParseError({
        message: `Could not write ${file}: ${causeMessage(cause)}`,
        filePath: file,
        line: undefined,
        column: undefined,
        remediation: `Ensure ${file} is writable and its parent directory exists.`,
        cause,
      }),
  });

const remoteEntries = (landofile: typeof LandofileShape.Type): ReadonlyArray<AppRemoteEntry> =>
  Object.entries(landofile.remotes ?? {}).map(([name, config]) => ({ name, config }));

const chooseRemote = Effect.fnUntraced(function* (
  landofile: typeof LandofileShape.Type,
  requested: string | undefined,
): Effect.fn.Return<AppRemoteEntry, RemoteProviderUnavailableError> {
  const entries = remoteEntries(landofile);
  const match = requested === undefined ? entries[0] : entries.find((entry) => entry.name === requested);
  if (match !== undefined) return match;

  const sourceOption = yield* Effect.serviceOption(RemoteSource);
  if (sourceOption._tag === "Some" && (requested === undefined || sourceOption.value.id === requested)) {
    return { name: sourceOption.value.id, config: { source: sourceOption.value.id } };
  }
  return yield* Effect.fail(unavailable(requested));
});

const resolveRemoteSource = Effect.fnUntraced(function* (entry: AppRemoteEntry) {
  const sourceOption = yield* Effect.serviceOption(RemoteSource);
  if (sourceOption._tag === "None") return yield* Effect.fail(unavailable(entry.config.source));
  const source = sourceOption.value;
  if (source.id !== entry.config.source) return yield* Effect.fail(unavailable(entry.config.source));
  return source;
});

const loadRemoteLandofile = Effect.fnUntraced(function* (cwd?: string) {
  const loaded = yield* loadUserLandofileAt(yield* LandofileService, cwd ?? (yield* discoveryCwd()));
  yield* registerResolvedLandofileRedaction(loaded);
  return loaded;
});

const resolvePlan = (target?: ResolvedAppTarget) => (loaded: LoadScopedLandofile) =>
  target === undefined
    ? AppPlanner.use((planner) => planner.plan(loaded, { purpose: "existing" }))
    : Effect.succeed(target.plan);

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

const defaultRemoteEnv = Effect.fnUntraced(function* (source: RemoteSourceShape, config: RemoteConfigType) {
  const environments = yield* source.listEnvironments(config);
  return environments.find((candidate) => candidate.default === true)?.id ?? environments[0]?.id ?? "dev";
});

const datasetContext = (plan: AppPlanBase, kind: DatasetKind, landofile: typeof LandofileShape.Type) => ({
  app: plan.id,
  plan,
  ...(landofile.sync?.[kind]?.service === undefined ? {} : { service: landofile.sync[kind].service }),
  ...(landofile.sync?.[kind] === undefined ? {} : { binding: landofile.sync[kind] }),
});

const confirmDestructive = Effect.fnUntraced(function* (
  message: string,
  options: RemoteSyncOptions,
  confirm?: RemoteSyncConfirmation,
) {
  if (options.yes === true || options.noInteractive === true) return;
  const confirmed = confirm === undefined ? undefined : yield* confirm(message);
  if (confirmed === undefined) {
    return yield* Effect.fail(
      new RemoteProtectedEnvError({
        message: "Remote sync requires confirmation, but no InteractionService is available.",
        remediation:
          "Provide an InteractionService or re-run with -y/--yes after verifying the remote target.",
      }),
    );
  }
  if (!confirmed) {
    return yield* Effect.fail(
      new RemoteProtectedEnvError({
        message: "Remote sync was not confirmed.",
        remediation: "Re-run with -y/--yes after verifying the selected remote and environment.",
      }),
    );
  }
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
) {
  const loaded = yield* loadRemoteLandofile(options.cwd);
  const entries = remoteEntries(loaded.document);
  return yield* Effect.forEach(
    options.remote === undefined ? entries : entries.filter((entry) => entry.name === options.remote),
    redactEntry,
  );
});

export const appRemoteAdd = Effect.fn("AppOperation.remoteAdd")(function* (
  options: RemoteAddOptions,
): Effect.fn.Return<
  AppRemoteMutationResult,
  LandofileNotFoundError | LandofileParseError | LandofileFormConflictError
> {
  const loaded = yield* loadMutationLandofile(options.cwd, options.name);
  const remotes = {
    ...(isPlainRecord(loaded.authored.remotes) ? loaded.authored.remotes : {}),
    [options.name]: options.config,
  };
  const next = { ...loaded.authored, remotes };
  yield* writeLandofile(loaded.file, next);
  return yield* redactMutationResult({
    app: loaded.landofile.name ?? "app",
    remote: options.name,
    file: loaded.file,
    config: options.config,
  });
});

export const appRemoteRemove = Effect.fn("AppOperation.remoteRemove")(function* (
  options: RemoteRemoveOptions,
): Effect.fn.Return<
  AppRemoteMutationResult,
  LandofileNotFoundError | LandofileParseError | LandofileFormConflictError | RemoteError
> {
  const loaded = yield* loadMutationLandofile(options.cwd, options.name);
  const existing = loaded.landofile.remotes?.[options.name];
  if (existing === undefined) {
    return yield* Effect.fail(
      new RemoteError({
        message: `Remote ${options.name} is not configured in this Landofile.`,
        remote: options.name,
        remediation: `Add remote ${options.name} under remotes: in the Landofile, then retry.`,
      }),
    );
  }
  const { [options.name]: _removed, ...remotes } = isPlainRecord(loaded.authored.remotes)
    ? loaded.authored.remotes
    : {};
  const next = { ...loaded.authored, remotes };
  yield* writeLandofile(loaded.file, next);
  return yield* redactMutationResult({
    app: loaded.landofile.name ?? "app",
    remote: options.name,
    file: loaded.file,
    config: existing,
  });
});

export const appRemoteEnvList = Effect.fn("AppOperation.remoteEnvList")(function* (
  options: RemoteEnvListOptions = {},
): Effect.fn.Return<ReadonlyArray<RemoteEnvironmentType>, RemoteSyncError, LandofileService> {
  const loaded = yield* loadRemoteLandofile(options.cwd);
  const entry = yield* chooseRemote(loaded.document, options.remote);
  const source = yield* resolveRemoteSource(entry);
  return yield* source.listEnvironments(entry.config);
});

export const appRemoteTest = Effect.fn("AppOperation.remoteTest")(function* (
  options: RemoteTestOptions = {},
): Effect.fn.Return<RemoteTestResult, RemoteSyncError, LandofileService> {
  const loaded = yield* loadRemoteLandofile(options.cwd);
  const entry = yield* chooseRemote(loaded.document, options.remote);
  const source = yield* resolveRemoteSource(entry);
  if (source.test !== undefined) return yield* source.test(entry.config, options.env);
  const environments = yield* source.listEnvironments(entry.config);
  const env =
    options.env ?? environments.find((candidate) => candidate.default === true)?.id ?? environments[0]?.id;
  return {
    ok: env !== undefined,
    ...(env === undefined ? {} : { env }),
    message: "RemoteSource resolved.",
  };
});

export const appRemoteSetup = Effect.fn("AppOperation.remoteSetup")(function* (
  options: RemoteSetupOptions = {},
) {
  return yield* appRemoteTest(options);
});

const appPullWithPlan = Effect.fnUntraced(function* <E, R>(
  options: RemoteSyncOptions,
  planFor: (loaded: LoadScopedLandofile) => Effect.Effect<AppPlanBase, E, R>,
  confirm?: RemoteSyncConfirmation,
): Effect.fn.Return<SyncResultType, PullAppError | E, R | LandofileService> {
  const loaded = yield* loadRemoteLandofile(options.cwd);
  const entry = yield* chooseRemote(loaded.document, options.remote);
  const source = yield* resolveRemoteSource(entry);
  const dataset = yield* Effect.serviceOption(Dataset);
  if (dataset._tag === "None") return yield* Effect.fail(missingDataset());
  const kinds = yield* datasetKinds(source.capabilities.datasets, options.only);
  const missingKind = kinds.find((kind) => kind !== dataset.value.kind);
  if (missingKind !== undefined) return yield* Effect.fail(missingDataset(missingKind));
  const env = options.env ?? (yield* defaultRemoteEnv(source, entry.config));
  const plan = yield* planFor(loaded);
  const artifacts: DataEndpoint[] = [];
  const snapshots = [];
  let changed = false;
  yield* confirmDestructive(`Pull ${kinds.join(", ")} from ${entry.name}@${env}?`, options, confirm);
  for (const kind of kinds) {
    const locator = yield* source.resolve(entry.config, env, kind);
    const artifact = yield* Effect.scoped(
      source.fetch(locator, options.force === undefined ? {} : { force: options.force }),
    );
    artifacts.push(artifact);
    const ctx = datasetContext(plan, kind, loaded.document);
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

export const appPullForTarget = Effect.fn("AppOperation.pullForTarget")(function* (
  options: RemoteSyncOptions | undefined,
  target: ResolvedAppTarget,
  confirm?: RemoteSyncConfirmation,
): Effect.fn.Return<SyncResultType, PullAppError, LandofileService> {
  return yield* appPullWithPlan(
    { ...(options ?? {}), cwd: options?.cwd ?? target.root },
    () => Effect.succeed(target.plan),
    confirm,
  );
});

export const appPull = Effect.fn("AppOperation.pull")(function* (
  options: RemoteSyncOptions = {},
  target?: ResolvedAppTarget,
  confirm?: RemoteSyncConfirmation,
): Effect.fn.Return<SyncResultType, RemoteSyncCommandError, RemoteSyncServices> {
  const cwd = options.cwd ?? target?.root;
  return yield* appPullWithPlan(
    cwd === undefined ? options : { ...options, cwd },
    resolvePlan(target),
    confirm,
  );
});

const appPushWithPlan = Effect.fnUntraced(function* <E, R>(
  options: RemoteSyncOptions,
  planFor: (loaded: LoadScopedLandofile) => Effect.Effect<AppPlanBase, E, R>,
  confirm?: RemoteSyncConfirmation,
): Effect.fn.Return<SyncResultType, PushAppError | E, R | LandofileService> {
  const loaded = yield* loadRemoteLandofile(options.cwd);
  const entry = yield* chooseRemote(loaded.document, options.remote);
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
  const dataset = yield* Effect.serviceOption(Dataset);
  if (dataset._tag === "None") return yield* Effect.fail(missingDataset());
  const kinds = yield* datasetKinds(source.capabilities.datasets, options.only);
  const missingKind = kinds.find((kind) => kind !== dataset.value.kind);
  if (missingKind !== undefined) return yield* Effect.fail(missingDataset(missingKind));
  const env = options.env ?? (yield* defaultRemoteEnv(source, entry.config));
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
  const plan = yield* planFor(loaded);
  const artifacts: DataEndpoint[] = [];
  yield* confirmDestructive(`Push ${kinds.join(", ")} to ${entry.name}@${env}?`, options, confirm);
  for (const kind of kinds) {
    const ctx = datasetContext(plan, kind, loaded.document);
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

export const appPushForTarget = Effect.fn("AppOperation.pushForTarget")(function* (
  options: RemoteSyncOptions | undefined,
  target: ResolvedAppTarget,
  confirm?: RemoteSyncConfirmation,
): Effect.fn.Return<SyncResultType, PushAppError, LandofileService> {
  return yield* appPushWithPlan(
    { ...(options ?? {}), cwd: options?.cwd ?? target.root },
    () => Effect.succeed(target.plan),
    confirm,
  );
});

export const appPush = Effect.fn("AppOperation.push")(function* (
  options: RemoteSyncOptions = {},
  target?: ResolvedAppTarget,
  confirm?: RemoteSyncConfirmation,
): Effect.fn.Return<SyncResultType, RemoteSyncCommandError, RemoteSyncServices> {
  const cwd = options.cwd ?? target?.root;
  return yield* appPushWithPlan(
    cwd === undefined ? options : { ...options, cwd },
    resolvePlan(target),
    confirm,
  );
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
