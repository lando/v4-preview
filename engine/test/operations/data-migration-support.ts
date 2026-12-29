import { APP_LABEL, STORE_LABEL, VOLUME_INSTANCE_LABEL } from "@lando/container-runtime/labels";
import { STORAGE_SCOPE_LABEL } from "@lando/container-runtime/volume-classes";
import { volumeOwnershipLabels } from "@lando/container-runtime/volume-ownership";
import { makeDataMoverService } from "@lando/data-mover/service";
import { makeLandoPaths } from "@lando/paths";
import { DataTransferError, ProviderUnavailableError, StateStoreError } from "@lando/sdk/errors";
import {
  type AppPlan,
  type AppPlanBase,
  PortNumber,
  PortablePath,
  type ServiceDataMigration,
  ServiceName,
  type ServicePlan,
  SnapshotId,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import {
  DataMover,
  type EphemeralRunSpec,
  type ExecChunk,
  type RuntimeProviderShape,
  type ServiceRuntimeInfo,
  ToolingEngine,
} from "@lando/sdk/services";
import { TestFileSyncEngine, makeAppPlanFixture } from "@lando/sdk/test";
import { recordDatabaseMigration } from "@lando/state-store/database-migration";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { DateTime, Effect, Layer, Stream } from "effect";
import { containerHolding, outputRegisteredTestProvider } from "../../src/testing/output-provider.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { withAcceleratedBind } from "../accelerated-plan.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";
import { emptySnapshots } from "./data-mover-support.ts";
import {
  type UpgradePolicy,
  databaseRuntime,
  imageIdOf,
  pulledDatabaseImage,
  unstamped,
  versionedPlan,
} from "./data-version-support.ts";
import { withAuthoredProjectEvents } from "./event-plan.ts";
import { recordingEngine } from "./event-recording-engine.ts";
import {
  plan as basePlan,
  harnessCapabilities,
  makeHarness,
  web,
} from "./start-progress-topology-support.ts";

export const OLD = "10.11";
export const NEW = "11.4";
export const database = web.name;
export const other = ServiceName.make("other");

const otherStore = { kind: "data", scope: "service", name: "other-data" } as const;

export const contract: ServiceDataMigration = {
  dump: { command: ["fake-dump"] },
  load: { command: ["fake-load"] },
  image: "official/mariadb",
  notes: {
    setting: "The new version does not support the setting {detail}.",
    files: "These files were too large to move: {detail}.",
  },
  reasons: {
    "missing-extension": {
      message: "the new image has no {detail} extension.",
      remediation: "Use an image that has {detail}, then retry.",
    },
  },
};

/** Every place a move can fail or be cut off. */
export type Window =
  | "restore-point"
  | "dump"
  | "load"
  | "load-reason"
  | "load-early-exit"
  | "load-cut"
  | "load-failed"
  | "dump-failed"
  | "commit"
  | "commit-record"
  | "commit-unknown-old"
  | "commit-unknown-new"
  | "other-applied"
  | "before-apply"
  | "apply"
  | "replacement"
  | "unhealthy";

interface Data {
  readonly version: string;
  readonly rows: string;
}

interface Container {
  readonly id: string;
  readonly version: string;
  status: "running" | "exited" | "removed";
}

/** A value a database container got from a secret, which no plan names. */
export const HELD_SECRET = "supplied-to-the-container";

const encode = (value: string) => new TextEncoder().encode(value);
const chunk = (kind: "stdout" | "stderr", value: string): ExecChunk => ({ kind, chunk: encode(value) });

/** Where the fake runtime lets a replacement build its data, inside the volume. */
export const STAGING = ".lando-import-1";

/**
 * One machine with one database volume. It outlives each command, so a test can run several in a row.
 * It throws when two servers would have the volume open, or when a server would open data it cannot read.
 */
export const makeMachine = (
  input: {
    readonly container?: "running" | "exited" | "absent";
    readonly applied?: "none";
    readonly data?: Data;
    readonly upgrade?: UpgradePolicy;
    /** The version the app last ran. */
    readonly ran?: string;
    readonly subpath?: string;
    /** A second service with its own storage. It needs the database, or it starts in an apply before it. */
    readonly withOther?: boolean | "applied-first";
    /** Mounts the database service has besides its data volume. */
    readonly mounts?: ServicePlan["mounts"];
    readonly accelerated?: boolean;
    /** The app builds the database image from its own Dockerfile. */
    readonly built?: boolean;
    /** A volume from before Lando, which carries none of its labels. */
    readonly adopted?: boolean;
    /** Whether a container can mount a directory inside a volume. */
    readonly volumeSubpath?: false;
  } = {},
) => {
  const stateStore = makeTestStateStore();
  const { nonSqlCreds: _creds, sqlite: _sqlite, ...base } = web;
  const service: ServicePlan = {
    ...base,
    environment: { ...base.environment, DB_PASSWORD: "hunter2-secret" },
    connection: {
      family: "mariadb",
      port: PortNumber.make(3306),
      creds: { user: "user", password: "hunter2-secret", database: "db" },
    },
  };
  const planAt = (version: string): AppPlan => {
    const plan = databasePlan(version);
    return input.accelerated === true
      ? withAcceleratedBind(plan, database, {
          type: "bind",
          role: "app",
          source: plan.root,
          target: PortablePath.make("/app"),
          readOnly: false,
          realization: "accelerated",
          excludes: [],
          includes: [],
          mountKey: "app-mount",
        })
      : plan;
  };
  const databasePlan = (version: string): AppPlan => {
    const versioned = versionedPlan(basePlan, service, version, input.upgrade ?? contract);
    const db = versioned.services[database];
    if (db === undefined) throw new Error("fixture requires the database");
    return makeAppPlanFixture({
      ...versioned,
      services: {
        [database]: {
          ...db,
          ...(input.withOther === "applied-first" ? { provenance: { derivedFrom: other } } : {}),
          mounts: [
            ...db.mounts.map((mount) =>
              mount.type === "volume" && input.subpath !== undefined
                ? { ...mount, subpath: input.subpath }
                : mount,
            ),
            ...(input.mounts ?? []),
          ],
        },
        ...(input.withOther
          ? {
              [other]: {
                ...web,
                name: other,
                endpoints: [],
                mounts: [
                  {
                    type: "volume" as const,
                    store: otherStore.name,
                    target: PortablePath.make("/data"),
                    readOnly: false,
                    origin: "service" as const,
                  },
                ],
                ...(input.withOther === true
                  ? {
                      dependsOn: [
                        { service: database, condition: "service_started" as const, required: true },
                      ],
                    }
                  : {
                      extensions: {
                        "@lando/core/service-features": {
                          buildSteps: [{ id: "prepare", phase: "app", command: "true" }],
                        },
                      },
                    }),
              },
            }
          : {}),
      },
      ...(input.withOther ? { stores: [otherStore, ...versioned.stores] } : {}),
      primaryService: versioned.primaryService,
    });
  };
  /** The plan once its image is built, under a name that says what went into it. */
  const afterBuild = <P extends AppPlanBase>(plan: P, version: string): P => {
    const db = plan.services[database];
    return input.built !== true || db === undefined
      ? plan
      : {
          ...plan,
          services: {
            ...plan.services,
            [database]: {
              ...db,
              artifact: { kind: "ref", ref: `lando-build/web:${version}`, origin: "build" },
            },
          },
        };
  };
  const beforeBuild = (plan: AppPlan): AppPlan => {
    const db = plan.services[database];
    return input.built !== true || db === undefined
      ? plan
      : makeAppPlanFixture({
          ...plan,
          services: {
            ...plan.services,
            [database]: {
              ...db,
              artifact: { kind: "build", context: plan.root, specInline: "FROM scratch" },
            },
          },
          primaryService: plan.primaryService,
        });
  };
  const ran = input.ran ?? OLD;
  const first = afterBuild(planAt(ran), ran);
  const owner = planAppIdentity(first);
  const store = first.stores.at(-1);
  if (store === undefined) throw new Error("fixture requires a store");
  const ref = { app: planDataId(first), store: store.name };
  const identity = {
    nativeName: ref.store,
    coordinationKey: `machine:${ref.store}`,
    generation: "generation-1",
    ownerRoot: owner.appRoot,
    origin: input.adopted === true ? ("adopted" as const) : ("created" as const),
  };
  const otherLocation = {
    nativeName: otherStore.name,
    coordinationKey: `machine:${otherStore.name}`,
  };
  const labels = {
    [APP_LABEL]: ref.app,
    [STORE_LABEL]: store.name,
    [STORAGE_SCOPE_LABEL]: store.scope,
    [VOLUME_INSTANCE_LABEL]: identity.generation,
    ...volumeOwnershipLabels(first, store),
  };
  const world = {
    data: input.data ?? { version: ran, rows: "all rows" },
    interrupted: undefined as "old" | "new" | undefined,
    container:
      input.container === "absent" || input.applied === "none"
        ? undefined
        : ({ id: "old", version: ran, status: input.container ?? "running" } as Container),
    applied: input.applied === "none" ? undefined : first,
    /** Helpers that run on the volume, by whether their command still lives. */
    helpers: [] as { readonly name: string; readonly stale: boolean }[],
    snapshots: new Map<SnapshotId, Data>(),
    /** What the runtime was asked to do that changes or opens something. */
    actions: [] as string[],
    pulls: [] as string[],
    images: new Set<string>(["all"]),
    runs: [] as EphemeralRunSpec[],
    /** Commands whose container still exists. */
    open: new Set<EphemeralRunSpec>(),
    /** What the loader wrote into the staging directory. */
    staged: undefined as Data | undefined,
    onRun: undefined as ((spec: EphemeralRunSpec) => void) | undefined,
    free: 1_000_000,
    /** The data lost its version record. */
    unreadable: false,
    /** Why nothing can read the version while the current container is up. */
    hidden: undefined as "no record" | "exec fails" | "restarting" | "paused" | undefined,
    /** Every look at the runtime. */
    asked: [] as string[],
    created: 0,
    otherGeneration: "other-1" as string | undefined,
    /** Fails the first look at the database container for which this holds. */
    containerUnobserved: undefined as (() => boolean) | undefined,
  };
  const serverRuns = () => world.container?.status === "running";
  const openData = (version: string) => {
    if (world.helpers.length > 0) throw new Error("A server opened the volume next to a helper.");
    if (world.interrupted !== undefined) throw new Error("A server opened half-replaced data.");
    if (input.upgrade === "in-place" && world.data.version === OLD) world.data = { ...world.data, version };
    if (world.data.version !== version)
      throw new Error(`Server ${version} opened ${world.data.version} data.`);
  };

  const command = (options: {
    readonly to: string;
    readonly at?: Window | undefined;
    readonly what?: "fail" | "hang";
    /** Fails every pull of these references. */
    readonly missing?: readonly string[];
    /** Runs when the window is reached. */
    readonly reached?: Effect.Effect<void>;
    /** What each command writes to standard error before it ends, in these chunks. */
    readonly says?: { readonly dump?: readonly string[]; readonly load?: readonly string[] };
    /** How many pulls of the new image fail before one works. */
    readonly lateImage?: number;
    /** An event step puts another version under the name of the new image. */
    readonly retag?: {
      readonly event: "post-stop" | "pre-start";
      readonly to: string;
      readonly removesContainer?: true;
    };
  }) => {
    const authored = beforeBuild(unstamped(planAt(options.to)));
    const desired =
      options.retag === undefined
        ? authored
        : withAuthoredProjectEvents(authored, { [options.retag.event]: ["retag"] });
    /** The version that the image named `options.to` holds. */
    let tagged = options.to;
    const versionIn = (ref: string) => {
      const version = ref.split(":").at(-1) ?? "";
      return version === options.to ? tagged : version;
    };
    const failure = new ProviderUnavailableError({
      providerId: basePlan.provider,
      operation: "fake",
      message: "The fake runtime failed.",
      remediation: "Fix the fake runtime.",
    });
    let spent = false;
    let late = options.lateImage ?? 0;
    /** Fails or hangs here, once, when this is the window under test. */
    const window = (...names: readonly Window[]) =>
      Effect.suspend((): Effect.Effect<void, ProviderUnavailableError> => {
        if (spent || options.at === undefined || !names.includes(options.at)) return Effect.void;
        spent = true;
        const reached = options.reached ?? Effect.void;
        return reached.pipe(Effect.andThen(options.what === "hang" ? Effect.never : Effect.fail(failure)));
      });
    const inspect: RuntimeProviderShape["inspect"] = (target) =>
      Effect.gen(function* (): Effect.fn.Return<ServiceRuntimeInfo, ProviderUnavailableError> {
        world.asked.push(`inspect ${target.service}`);
        if (target.service === database && world.containerUnobserved?.() === true) {
          world.containerUnobserved = undefined;
          return yield* failure;
        }
        const {
          imageIdentity: _image,
          containerId: _id,
          ...runtime
        } = databaseRuntime(first, target.service);
        const published = {
          ...runtime,
          app: target.app,
          publications: {
            status: "present" as const,
            bindings: [{ port: 3000, transport: "tcp" as const, bindAddress: "127.0.0.1", hostPort: 3000 }],
          },
        };
        if (target.service === other)
          return { ...published, containerId: "other-container", imageIdentity: imageIdOf("22") };
        const { container } = world;
        if (container === undefined) return { ...published, status: "absent" };
        const own = { containerId: container.id, imageIdentity: imageIdOf(container.version) };
        if (container.status !== "running") return { ...published, ...own, status: "exited" };
        if (world.hidden === "restarting" || world.hidden === "paused")
          return { ...published, ...own, status: world.hidden };
        return options.at === "unhealthy" && container.id !== "old"
          ? { ...published, ...own, health: "unhealthy" }
          : { ...published, ...own };
      });
    /** A command that says something and exits with a failure, once. */
    const endsWith = (said: readonly string[] = []) => {
      spent = true;
      return Stream.make<ExecChunk[]>(...said.map((line) => chunk("stderr", line)), { exitCode: 3 });
    };
    const runStream: RuntimeProviderShape["runStream"] = (spec) =>
      Stream.unwrap(
        Effect.acquireRelease(
          Effect.sync(() => world.open.add(spec)),
          () => Effect.sync(() => world.open.delete(spec)),
        ).pipe(Effect.map(() => outputOf(spec))),
      );
    const outputOf = (spec: EphemeralRunSpec): Stream.Stream<ExecChunk, ProviderUnavailableError> => {
      world.runs.push(spec);
      world.onRun?.(spec);
      const [entrypoint] = spec.entrypoint ?? [];
      if (entrypoint === "fake-dump") {
        if (serverRuns()) throw new Error("The dump opened the volume next to a running server.");
        if (spec.image !== imageIdOf(world.data.version) && !spec.image.endsWith(world.data.version))
          throw new Error(`${spec.image} cannot read ${world.data.version} data.`);
        world.actions.push("dump");
        if (options.at === "dump-failed" && !spent) return endsWith(options.says?.dump);
        return Stream.concat(
          Stream.make(chunk("stdout", `${world.data.rows.slice(0, 4)}`)),
          Stream.concat(
            Stream.fromEffectDrain(window("dump")),
            Stream.make<ExecChunk[]>(
              chunk("stdout", world.data.rows.slice(4)),
              ...(options.says?.dump ?? []).map((said) => chunk("stderr", said)),
              { exitCode: 0 },
            ),
          ),
        );
      }
      world.actions.push("load");
      if (spec.mounts?.length !== 1 || spec.mounts[0]?.subpath !== STAGING)
        throw new Error("The loader must get the staging directory and nothing else of the volume.");
      if (options.at === "load-reason" && !spent)
        return endsWith(["noise\nlando-data-migration-reason missing-extension postgis\n"]);
      if (options.at === "load-failed" && !spent) return endsWith(options.says?.load);
      if (options.at === "load-early-exit" && !spent) {
        spent = true;
        world.staged = { version: NEW, rows: "half" };
        return Stream.make<ExecChunk[]>({ exitCode: 0 });
      }
      const loaded = Effect.gen(function* () {
        let rows = "";
        if (spec.stdinStream !== undefined)
          yield* Effect.promise(async () => {
            for await (const bytes of spec.stdinStream ?? []) rows += new TextDecoder().decode(bytes);
          });
        return rows;
      });
      return Stream.concat(
        Stream.fromEffectDrain(window("load")),
        Stream.unwrap(
          loaded.pipe(
            Effect.map((rows) => {
              world.staged = { version: tagged, rows };
              const cut = options.at === "load-cut" && !spent;
              if (cut) spent = true;
              return Stream.make<ExecChunk[]>(
                ...(options.says?.load ?? []).map((said) => chunk("stderr", said)),
                ...(cut ? [] : [{ exitCode: 0 }]),
              );
            }),
          ),
        ),
      );
    };
    const commit = (next: Data) => {
      if (serverRuns()) throw new Error("The volume was replaced under a running server.");
      world.data = next;
      world.interrupted = undefined;
    };
    const harness = makeHarness({
      plannedApp: desired,
      buildResult: (plan) => afterBuild(plan, options.to),
      ...(input.accelerated === true
        ? {
            persistAppliedFileSync: true,
            fileSync: { ...TestFileSyncEngine, id: "mutagen", isAvailable: Effect.succeed(true) },
          }
        : {}),
      appliedPlans: world.applied === undefined ? [] : [world.applied],
      resolveAppliedPlan: () => Effect.succeed(world.applied ?? desired),
      stateStore,
      inspect,
      locateVolume: ({ store: name }) =>
        name === otherStore.name
          ? Effect.succeed(
              world.otherGeneration === undefined
                ? { ...otherLocation, presence: "absent" }
                : {
                    ...otherLocation,
                    presence: "present",
                    identity: { ...identity, ...otherLocation, generation: world.otherGeneration },
                    labels: {
                      [APP_LABEL]: ref.app,
                      [STORE_LABEL]: otherStore.name,
                      [STORAGE_SCOPE_LABEL]: otherStore.scope,
                      [VOLUME_INSTANCE_LABEL]: world.otherGeneration,
                      ...volumeOwnershipLabels(first, otherStore),
                    },
                  },
            )
          : Effect.succeed({
              nativeName: ref.store,
              coordinationKey: identity.coordinationKey,
              presence: "present",
              identity,
              labels: input.adopted === true ? {} : labels,
            }),
      dataMoverLayer: Layer.effect(
        DataMover,
        Effect.gen(function* () {
          const real = makeDataMoverService(
            Effect.sync(() => provider()),
            { publish: () => Effect.void, redactText: (text) => text },
            {
              paths: makeLandoPaths({ env: {}, userDataRoot: harness.userDataRoot }),
              stateStore: {
                ...stateStore.service,
                open: (spec) =>
                  (spec.namespace === "volume-publication" ? window("commit-record") : Effect.void).pipe(
                    Effect.catch((cause) =>
                      Effect.fail(
                        new StateStoreError({
                          reason: "io",
                          operation: "open",
                          cause,
                          remediation: "Free some space.",
                        }),
                      ),
                    ),
                    Effect.andThen(stateStore.service.open(spec)),
                  ),
              },
              providerRegistry: harness.runtimeProviderRegistry,
              privateFileAccess: ownerOnlyFileAccess,
            },
          );
          return DataMover.of({
            ...emptySnapshots,
            upgradeVolume: real.upgradeVolume,
            snapshot: (target, _opts, onCommit) =>
              withPhysicalVolumeLock(
                stateStore.service,
                { key: identity.coordinationKey, name: identity.nativeName, mode: "exclusive" },
                Effect.gen(function* () {
                  if (serverRuns()) throw new Error("A running database was copied.");
                  const id = SnapshotId.make(`point-${world.snapshots.size + 1}`);
                  world.actions.push("snapshot");
                  world.snapshots.set(id, world.data);
                  const handle = { id, ownerKey: owner.ownerKey, store: target };
                  onCommit?.(handle);
                  yield* window("restore-point").pipe(
                    Effect.catchTag("ProviderUnavailableError", (cause) =>
                      Effect.fail(
                        new DataTransferError({
                          operation: "snapshot",
                          message: cause.message,
                          remediation: cause.remediation ?? "",
                          cause,
                        }),
                      ),
                    ),
                  );
                  return handle;
                }),
              ).pipe(Effect.catchTag("StateStoreError", Effect.die)),
            removeSnapshot: ({ id }) => Effect.sync(() => void world.snapshots.delete(id)),
            listSnapshots: () =>
              Effect.succeed(
                [...world.snapshots].map(([id, data], index) => ({
                  id,
                  store: ref,
                  owner,
                  digest: "sha256:snapshot",
                  sizeBytes: 10,
                  createdAt: DateTime.makeUnsafe(index),
                  metadata: {
                    service: database,
                    recoveryReason: "upgrade" as const,
                    volumeInstanceId: identity.generation,
                    family: "mariadb",
                    imageIdentity: imageIdOf(data.version),
                    dataVersion: { label: "MariaDB", series: data.version, source: "record" as const },
                  },
                })),
              ),
          });
        }),
      ),
      exec: () =>
        Effect.suspend(() =>
          world.hidden === "exec fails"
            ? Effect.fail(failure)
            : Effect.succeed({
                exitCode: 0,
                stdout:
                  world.unreadable || world.hidden !== undefined
                    ? "-\0"
                    : `+${world.data.version}.7-MariaDB\n\0`,
                stderr: "",
              }),
        ),
      providerOverrides: {
        capabilities: {
          ...harnessCapabilities,
          artifactPull: true,
          volumeArchive: true,
          volumeSubpath: input.volumeSubpath ?? true,
          serviceExec: true,
        },
        pullArtifact: (spec) =>
          Effect.suspend(() => {
            world.pulls.push(`${spec.policy}:${spec.ref}`);
            if (spec.ref === `mariadb:${options.to}` && late > 0) {
              late -= 1;
              return Effect.fail(failure);
            }
            if (options.missing?.some((ref) => spec.ref.startsWith(ref))) return Effect.fail(failure);
            const version = [OLD, NEW].find((candidate) => spec.ref === imageIdOf(candidate));
            const pulled = pulledDatabaseImage(
              {
                ...spec,
                ref:
                  version === undefined
                    ? spec.ref.includes("@")
                      ? spec.ref
                      : `mariadb:${versionIn(spec.ref)}`
                    : `mariadb:${version}`,
              },
              basePlan.provider,
            );
            return Effect.succeed({ ...pulled, ref: spec.ref });
          }),
        findArtifact: (spec) =>
          Effect.sync(() => ({
            ...pulledDatabaseImage({ ...spec, ref: `mariadb:${versionIn(spec.ref)}` }, basePlan.provider),
            ref: spec.ref,
          })),
        observeBoundVolume: (target) =>
          target.expectedContainerId === world.container?.id
            ? Effect.succeed({ ref, identity })
            : Effect.fail(failure),
        volumeHolders: (target, holderOptions) =>
          Effect.sync(() => {
            if (target.store === otherStore.name) return [];
            world.asked.push("holders");
            if (holderOptions?.reclaimStaleHelpers === true)
              world.helpers = world.helpers.filter(({ stale }) => {
                if (stale) world.actions.push("reclaim helper");
                return !stale;
              });
            return [
              ...(world.container === undefined
                ? []
                : [
                    {
                      id: world.container.id,
                      name: "app-web-1",
                      ...(serverRuns() ? {} : { idle: true as const }),
                    },
                  ]),
              ...world.helpers.map(({ name }) => ({ id: name, name, helper: true as const })),
            ];
          }),
        run: (spec) =>
          Effect.sync(() => {
            world.asked.push("run");
            if (spec.command[2]?.startsWith("du ") === true) {
              return {
                exitCode: 0,
                stdout: `2048\t/data\nFilesystem 1024-blocks Used Available Capacity Mounted\n/dev/x 9 9 ${world.free} 1% /data\n`,
                stderr: "",
              };
            }
            if (spec.command[2]?.includes("lando-volume-helper:reconcile") === true) {
              // Forward once the new data was in place, back otherwise, as the real script does.
              const verdict = world.interrupted === "new" ? "finished-swap" : "discarded-staging";
              world.interrupted = undefined;
              return {
                exitCode: 0,
                stdout: `lando-volume-reconcile:${verdict}\n`,
                stderr: "",
              };
            }
            if (serverRuns()) throw new Error("A helper read the volume next to a running server.");
            if (world.unreadable) return { exitCode: 0, stdout: "populated\0-\0", stderr: "" };
            return {
              exitCode: 0,
              stdout:
                world.interrupted === undefined
                  ? `populated\0+${world.data.version}.7-MariaDB\n\0`
                  : "interrupted\0",
              stderr: "",
            };
          }),
        runStream: (spec) =>
          outputRegisteredTestProvider({
            ...provider(),
            readContainerSecrets: () => Effect.succeed(containerHolding([HELD_SECRET])),
            runStream,
          }).runStream(spec),
        importVolume: (spec) =>
          Effect.gen(function* () {
            world.staged = undefined;
            if (spec.fill === undefined) throw new Error("A move must build the data in the volume.");
            yield* spec.fill({ type: "volume", store: ref.store, subpath: STAGING, readOnly: false });
            if (world.open.size > 0) throw new Error("The replacement began next to a migration container.");
            const next = world.staged as Data | undefined;
            if (next === undefined) throw new Error("The loader wrote nothing.");
            yield* window("commit");
            yield* spec.beforeCommit ?? Effect.void;
            if (!spent && options.at === "commit-unknown-old") world.interrupted = "old";
            if (!spent && options.at === "commit-unknown-new") {
              world.interrupted = "new";
              world.data = next;
            }
            yield* window("commit-unknown-old", "commit-unknown-new");
            world.actions.push("replace data");
            commit(next);
            spec.onCommit?.();
          }),
        removeVolume: (target) =>
          Effect.sync(() => {
            if (target.store !== otherStore.name) throw new Error("The database volume was removed.");
            world.actions.push("remove other-data");
            world.otherGeneration = undefined;
            return { outcome: "removed" as const };
          }),
        suspend: () =>
          Effect.sync(() => {
            world.actions.push("suspend");
            if (world.container !== undefined) world.container.status = "exited";
          }),
        resume: () =>
          Effect.sync(() => {
            const { container } = world;
            if (container === undefined) throw new Error("There is nothing to resume.");
            world.actions.push("resume");
            openData(container.version);
            container.status = "running";
          }),
        bringDown: (_target, downOptions) =>
          Effect.sync(() => {
            world.actions.push("stop");
            if (downOptions.containers === "remove") world.container = undefined;
            else if (world.container !== undefined) world.container.status = "exited";
            return downOptions.containers === "stop"
              ? { kind: "stopped" as const, containers: [] }
              : { kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } };
          }),
        bringDownObserved: (observed, containers) =>
          Effect.sync(() => {
            if (observed.service === database) {
              world.actions.push("stop");
              if (containers === "remove") world.container = undefined;
              else if (world.container !== undefined) world.container.status = "exited";
            }
            return {
              service: observed.service,
              action: containers === "stop" ? ("stopped" as const) : ("removed" as const),
            };
          }),
      },
      onApply: (applied, applyOptions) =>
        Effect.gen(function* () {
          world.actions.push(`apply ${Object.keys(applied.services).join(",")}`);
          const next = applied.services[database];
          const record = () => {
            world.applied = makeAppPlanFixture({
              ...((applyOptions?.recordedPlan ?? applied) as AppPlan),
              primaryService: desired.primaryService,
            });
          };
          if (next === undefined) {
            record();
            return yield* window("other-applied");
          }
          yield* window("before-apply", "apply");
          if (next.artifact?.kind !== "ref") throw new Error("fixture requires an image");
          const version = versionIn(next.artifact.ref);
          world.created += 1;
          world.hidden = undefined;
          world.container = { id: `new-${world.created}`, version, status: "exited" };
          yield* window("replacement");
          openData(version);
          world.container.status = "running";
          record();
        }),
    });
    const provider = (): RuntimeProviderShape => Effect.runSync(harness.selectProvider());
    return {
      ...harness,
      layer: Layer.merge(
        harness.layer,
        Layer.succeed(
          ToolingEngine,
          recordingEngine([], undefined, () => {
            tagged = options.retag?.to ?? tagged;
            if (options.retag?.removesContainer === true) world.container = undefined;
          }),
        ),
      ),
      target: {
        root: desired.root,
        plan: desired,
        app: { kind: "user" as const, id: desired.id, root: desired.root },
        ...(input.built === true
          ? {
              landofile: literalTestLandofile({
                name: "app",
                services: { [database]: { type: "mariadb", build: { context: "." } } },
              }),
            }
          : options.retag === undefined
            ? {}
            : { landofile: literalTestLandofile({ name: desired.name }, desired.root) }),
      },
      warnings: () =>
        harness.events.flatMap((event) =>
          event._tag === "message.warn" && event.code === "LANDO_DATABASE_VERSION_UNVERIFIED"
            ? [event.body]
            : [],
        ),
      infos: () => harness.events.flatMap((event) => (event._tag === "message.info" ? [event.body] : [])),
    };
  };
  const recordMove = withPhysicalVolumeLock(
    stateStore.service,
    { key: identity.coordinationKey, name: identity.nativeName, mode: "exclusive" },
    recordDatabaseMigration(stateStore.service, identity),
  );
  return {
    world,
    /** What the runtime was asked to run for one side. The two sides start in either order. */
    ran: (side: "dump" | "load") =>
      world.runs.find(({ entrypoint }) => entrypoint?.[0] === contract[side].command[0]),
    command,
    stateStore,
    /** What SIGKILL leaves: the record of a move, with nothing of it finished. */
    killDuringDump: recordMove,
    /** What `db:restore --any-series` leaves: other data under a server that nothing changed. */
    restore: (data: Data) =>
      recordMove.pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            world.data = data;
            if (world.container !== undefined) world.container.status = "exited";
          }),
        ),
      ),
    publication: readVolumePublication(stateStore.service, identity.coordinationKey),
  };
};

export type Machine = ReturnType<typeof makeMachine>;
