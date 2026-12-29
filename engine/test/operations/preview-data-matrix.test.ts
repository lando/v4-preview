import { describe, expect, test } from "bun:test";
import { APP_LABEL, STORE_LABEL, VOLUME_INSTANCE_LABEL } from "@lando/container-runtime/labels";
import { STORAGE_SCOPE_LABEL } from "@lando/container-runtime/volume-classes";
import { volumeOwnershipLabels } from "@lando/container-runtime/volume-ownership";
import type { PreviewAppOptions } from "@lando/sdk/app";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppPlan,
  PortNumber,
  type ServiceDataMigration,
  ServiceName,
  type ServicePlan,
  SnapshotId,
  type VolumeLocator,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import {
  type ArtifactPullSpec,
  BuildOrchestrator,
  DataMover,
  type EphemeralRunSpec,
  type ExecChunk,
  type PulledArtifact,
  type ServiceRuntimeInfo,
} from "@lando/sdk/services";
import { makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Layer, Result, Stream } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import { emptySnapshots } from "./data-mover-support.ts";
import {
  type DatabaseFamily,
  VERSION_ENV,
  databaseRuntime,
  imageIdOf,
  unstamped,
  versionedService,
} from "./data-version-support.ts";
import { appWith, makeWorld, service } from "./preview-world-support.ts";
import { harnessCapabilities } from "./start-progress-topology-support.ts";

const operations = ["start", "restart", "rebuild"] as const;
const sources = ["tag", "latest", "digest", "mirror", "dockerfile"] as const;
const policies = ["missing", "always", "never"] as const;
/** What the runtime has for the planned image before the command: nothing, or an image with a version. */
const locals = ["absent", "target", "data", "between"] as const;
const records = ["recorded", "unknown", "none"] as const;
const disks = ["older", "same", "newer", "absent"] as const;

type Source = (typeof sources)[number];
interface Case {
  readonly family: DatabaseFamily;
  readonly source: Source;
  readonly operation: PreviewAppOptions["operation"];
  readonly policy: (typeof policies)[number];
  readonly local: (typeof locals)[number];
  /** What the last start recorded: the version it ran, a service without its version, or no app at all. */
  readonly record: (typeof records)[number];
  /** The version of the stored data, compared to the one a registry or a new build gives. */
  readonly disk: (typeof disks)[number];
}

const migration: ServiceDataMigration = {
  dump: { command: ["dump"] },
  load: { command: ["load"] },
  image: "official/postgres",
  reasons: {},
};
const FAMILY = {
  mariadb: {
    label: "MariaDB",
    upgrade: "in-place",
    older: "10.11",
    between: "11.4",
    target: "11.8",
    newer: "12.3",
  },
  postgres: {
    label: "PostgreSQL",
    upgrade: migration,
    older: "14",
    between: "16",
    target: "17",
    newer: "18",
  },
} as const;

/** `latest` and a rebuilt Dockerfile keep their name when their version changes. */
const isMoving = (source: Source) => source === "latest" || source === "dockerfile";

const versionsOf = ({ family, local, disk }: Case) => {
  const { older, between, target, newer } = FAMILY[family];
  const data = { older, same: target, newer, absent: undefined }[disk];
  return { data, target, local: { absent: undefined, target, data, between }[local] };
};

/** Why a combination cannot happen, or repeats another one. */
const impossible = ({ source, policy, local, record, disk }: Case): string | undefined => {
  if (source === "dockerfile" && policy !== "missing") return "a build takes no pull policy";
  if (!isMoving(source) && (local === "data" || local === "between"))
    return "the reference names its version, so the local image has that one";
  if (local === "data" && disk === "same") return "the data has the target version, as in local=target";
  if (local === "data" && disk === "absent") return "there is no data";
  if (disk === "absent" && record !== "none") return "only a first start has no volume";
  return undefined;
};

/** Why a possible combination is left out to keep this file fast. */
const repeats = ({ family, source, policy, record }: Case): string | undefined => {
  if (family === "postgres" && policy !== "missing")
    return "the pull policy decides which image the command gets, whatever server is in it";
  if ((source === "digest" || source === "mirror") && record === "none")
    return "with nothing to compare a reference to, how it names its version makes no difference";
  return undefined;
};

const nameOf = ({ family, source, ...axes }: Case) =>
  Object.entries(axes)
    .map(([axis, value]) => `${axis}=${value}`)
    .join(" ");

const digestOf = (version: string) => `sha256:d${imageIdOf(version).slice("sha256:".length, -1)}`;
const context = AbsolutePath.make(makeProcessTestDir("lando-preview-matrix-"));
const store = { name: "db-data", scope: "service", kind: "data" } as const;
const name = ServiceName.make("db");

const refOf = (family: DatabaseFamily, source: Exclude<Source, "dockerfile">, version: string) =>
  ({
    tag: `${family}:${version}`,
    latest: `${family}:latest`,
    digest: `${family}@${digestOf(version)}`,
    mirror: `mirror.test:5000/library/${family}:${version}`,
  })[source];

/** The app with its database on one version. */
const appAt = (family: DatabaseFamily, version: string, overrides: Partial<ServicePlan>): AppPlan => {
  const { upgrade } = FAMILY[family];
  const connection: NonNullable<ServicePlan["connection"]> = {
    family,
    port: PortNumber.make(3306),
    creds: { user: "user", password: "password", database: "db" },
  };
  const db = versionedService(service("db", { connection }), {
    family,
    image: version,
    store: store.name,
    upgrade,
  });
  return appWith([makeServicePlanFixture({ ...db, ...overrides })], [store]);
};

/** One machine with one database, which the preview reads and the real command then changes. */
const makeCase = async (axes: Case) => {
  const { family, source, operation, policy, record } = axes;
  const versions = versionsOf(axes);
  const { older, between, target, newer } = FAMILY[family];
  const known = [older, between, target, newer];
  const planned = unstamped(
    appAt(family, versions.target, {
      artifact:
        source === "dockerfile"
          ? { kind: "build", context, specInline: "FROM scratch" }
          : { kind: "ref", ref: refOf(family, source, versions.target) },
      ...(policy === "missing" ? {} : { pullPolicy: policy }),
    }),
  );
  const state: {
    data: string | undefined;
    published: string;
    snapshots: number;
    staged: string | undefined;
  } = {
    data: versions.data,
    /** What the registry has under a moving name, and what a build makes. */
    published: versions.target,
    snapshots: 0,
    staged: undefined,
  };
  /** The images on this machine, by reference and by id. */
  const images = new Map<string, string>();
  const owner = planAppIdentity(planned);
  const ref = { app: planDataId(planned), store: store.name };
  const names = { nativeName: store.name, coordinationKey: `machine:${store.name}` };

  const unavailable = (what: string) =>
    new ProviderUnavailableError({
      providerId: planned.provider,
      operation: "pullArtifact",
      message: `${what} is not available.`,
      remediation: "Check the reference.",
    });
  const imageAs = (ref: string, version: string): PulledArtifact => ({
    ref,
    providerId: planned.provider,
    ...(source === "dockerfile" ? {} : { digest: digestOf(version) }),
    imageId: imageIdOf(version),
    env: { [VERSION_ENV[family]]: version },
  });
  const hold = (ref: string, version: string) => {
    images.set(ref, version);
    images.set(imageIdOf(version), version);
    world.engine.assets.images.set(ref, { Id: imageIdOf(version), Size: 1, Config: { Labels: {} } });
  };
  const inRegistry = (ref: string): string | undefined =>
    ref === `${family}:latest`
      ? state.published
      : known.find((version) => ref.endsWith(`:${version}`) || ref.endsWith(`@${digestOf(version)}`));
  const pullArtifact = (spec: ArtifactPullSpec) => {
    if (spec.ref.includes("alpine"))
      return Effect.succeed({
        ref: spec.ref,
        providerId: planned.provider,
        digest: spec.ref.slice(spec.ref.indexOf("@") + 1),
      });
    const local = images.get(spec.ref);
    const version = spec.policy !== "always" && local !== undefined ? local : inRegistry(spec.ref);
    if (version === undefined || (spec.policy === "never" && local === undefined))
      return Effect.fail(unavailable(spec.ref));
    hold(spec.ref, version);
    return Effect.succeed(imageAs(spec.ref, version));
  };

  const container = () => world.engine.containers.entries.values().next().value;
  const running = () => container()?.status === "running";
  const inspect = (): ServiceRuntimeInfo => {
    const { imageIdentity: _image, containerId: _id, ...runtime } = databaseRuntime(planned, name);
    const found = container();
    if (found === undefined) return { ...runtime, status: "absent" };
    return {
      ...runtime,
      containerId: found.id,
      imageIdentity: found.imageId ?? imageIdOf(images.get(found.config.Image) ?? "0"),
      status: found.status,
    };
  };
  const setStatus = (status: "running" | "exited") =>
    Effect.sync(() => {
      const found = container();
      if (found === undefined) throw new Error("There is no database container.");
      found.status = status;
    });
  const recordOnDisk = () => (state.data === undefined ? "-\0" : `+${state.data}.7\n\0`);
  const locate = (): VolumeLocator => {
    const labels = world.engine.assets.volumes.get(store.name)?.Labels;
    const generation = labels?.[VOLUME_INSTANCE_LABEL];
    return labels === undefined || generation === undefined
      ? { ...names, presence: "absent" }
      : {
          ...names,
          presence: "present",
          identity: { ...names, generation, ownerRoot: owner.appRoot, origin: "created" },
          labels,
        };
  };
  const output = (value: string): ExecChunk => ({ kind: "stdout", chunk: new TextEncoder().encode(value) });
  const runStream = (spec: EphemeralRunSpec): Stream.Stream<ExecChunk> => {
    if (spec.entrypoint?.[0] === "dump") return Stream.make<ExecChunk[]>(output("all rows"), { exitCode: 0 });
    return Stream.fromEffect(
      Effect.promise(async (): Promise<ExecChunk> => {
        for await (const _bytes of spec.stdinStream ?? []) {
          // The dump has to end before the new data is whole.
        }
        state.staged = images.get(spec.image);
        return { exitCode: 0 };
      }),
    );
  };
  const mover = DataMover.of({
    ...emptySnapshots,
    snapshot: (target, _options, onCommit) =>
      Effect.sync(() => {
        if (running()) throw new Error("A running database was copied.");
        state.snapshots += 1;
        const handle = {
          id: SnapshotId.make(`point-${state.snapshots}`),
          ownerKey: owner.ownerKey,
          store: target,
        };
        onCommit?.(handle);
        return handle;
      }),
    upgradeVolume: (_target, fill, options) =>
      Effect.gen(function* () {
        yield* fill({ type: "volume", store: store.name, subpath: "staging", readOnly: false });
        yield* options.beforeCommit ?? Effect.void;
        yield* options.onCommitting ?? Effect.void;
        if (state.staged === undefined) throw new Error("The new server loaded nothing.");
        state.data = state.staged;
        options.onCommit?.();
      }),
  });

  const stamped =
    versions.data === undefined || record === "none"
      ? undefined
      : appAt(family, versions.data, {
          artifact:
            source === "dockerfile"
              ? { kind: "ref", ref: "lando-build/earlier:1", origin: "build" }
              : {
                  kind: "ref",
                  ref: refOf(family, source, versions.data),
                  digest: digestOf(versions.data),
                },
        });
  const ran = stamped?.services[name];
  let applied = record === "unknown" && stamped !== undefined ? unstamped(stamped) : stamped;
  const world = makeWorld(planned, {
    builds: true,
    reportsServices: false,
    ...(applied === undefined ? {} : { applied }),
    seeds:
      ran === undefined || versions.data === undefined
        ? []
        : [
            {
              service: ran,
              imageId: imageIdOf(versions.data),
              status: operation === "start" ? "exited" : "running",
            },
          ],
    records: {
      ...(applied === undefined ? {} : { resolveAppliedPlan: () => Effect.sync(() => applied) }),
      inspect: () => Effect.sync(inspect),
      exec: () => Effect.sync(() => ({ exitCode: 0, stdout: recordOnDisk(), stderr: "" })),
      dataMoverLayer: Layer.succeed(DataMover, mover),
      locateVolume: () => Effect.sync(locate),
    },
    provider: {
      capabilities: {
        ...harnessCapabilities,
        artifactPull: true,
        volumeArchive: true,
        volumeSubpath: true,
        serviceExec: true,
      },
      findArtifact: ({ ref }) =>
        Effect.sync(() => {
          const version = images.get(ref);
          return version === undefined ? undefined : imageAs(ref, version);
        }),
      pullArtifact: (spec) => Effect.suspend(() => pullArtifact(spec)),
      buildArtifact: ({ ref }) =>
        Effect.sync(() => {
          hold(ref, state.published);
          return { ref, providerId: planned.provider };
        }),
      observeBoundVolume: () =>
        Effect.sync(() => {
          const { identity } = locate();
          return identity === undefined ? { ref } : { ref, identity };
        }),
      volumeHolders: () =>
        Effect.sync(() => {
          const found = container();
          return found === undefined
            ? []
            : [{ id: found.id, name: found.name, ...(running() ? {} : { idle: true as const }) }];
        }),
      run: () =>
        Effect.sync(() => {
          if (running()) throw new Error("A helper read the volume next to a running server.");
          return { exitCode: 0, stdout: `populated\0${recordOnDisk()}`, stderr: "" };
        }),
      runStream,
      suspend: () => setStatus("exited"),
      resume: () => setStatus("running"),
    },
  });
  if (versions.data !== undefined) {
    world.engine.assets.volumes.set(store.name, {
      Name: store.name,
      Labels: {
        [APP_LABEL]: ref.app,
        [STORE_LABEL]: store.name,
        [STORAGE_SCOPE_LABEL]: store.scope,
        [VOLUME_INSTANCE_LABEL]: "00000000-0000-4000-8000-000000000001",
        ...volumeOwnershipLabels(planned, store),
      },
    });
    if (ran !== undefined) images.set(imageIdOf(versions.data), versions.data);
  }
  if (versions.local !== undefined) {
    if (source === "dockerfile") {
      state.published = versions.local;
      const built = await Effect.runPromise(
        Effect.flatMap(BuildOrchestrator, (builds) => builds.build(planned)).pipe(
          Effect.provide(world.layer),
        ),
      );
      state.published = versions.target;
      const artifact = built.plan.services[name]?.artifact;
      if (applied !== undefined && artifact !== undefined)
        applied = appWith(
          Object.values(applied.services).map((db) => ({ ...db, artifact })),
          [store],
        );
    } else hold(refOf(family, source, versions.target), versions.local);
  }
  /** What the server the command started made of the data. */
  const openData = () => {
    if (!running() || state.data === undefined) return;
    const opened = images.get(inspect().imageIdentity ?? "");
    if (opened === undefined) throw new Error("The database runs an unknown image.");
    if (opened === state.data) return;
    if (family === "postgres" || Number.parseFloat(opened) < Number.parseFloat(state.data))
      throw new Error(`The ${opened} server cannot open ${state.data} data.`);
    state.data = opened;
  };
  return { state, versions, world, openData };
};

/** The image the command runs, when no registry or build can still change which one that is. */
const certainVersion = (axes: Case): string | undefined => {
  const { source, operation, policy } = axes;
  const { local, target } = versionsOf(axes);
  if (!isMoving(source)) return target;
  return policy === "never" || (policy === "missing" && operation !== "rebuild") ? local : undefined;
};

/** Runs the preview, then the command, and says what the preview got wrong. */
const judge = async (axes: Case): Promise<readonly string[]> => {
  const { operation, policy, local, record, source } = axes;
  const { state, versions, world, openData } = await makeCase(axes);
  const { notes } = Result.getOrThrow(await world.preview({ operation }));
  const note = notes.find(({ code }) => code === "data-version-unchecked")?.message;
  const named = note?.match(/stored data of (.+), and it /u)?.[1];
  const stated = named
    ?.match(/^db \(\D+ ([\d.]+) to ([\d.]+)\)$/u)
    ?.slice(1)
    .join(" to ");

  const { data: before } = versions;
  const outcome = await world.attempt({ operation });
  const refused = Result.isFailure(outcome) && outcome.failure._tag === "ServiceDataVersionError";
  if (Result.isFailure(outcome) && !refused) {
    const missing = policy === "never" && local === "absent";
    if (!missing || outcome.failure._tag !== "ProviderUnavailableError") throw outcome.failure;
  }
  if (Result.isSuccess(outcome)) openData();
  const changed = state.data !== before;
  const did = refused ? "refused" : changed ? `moved ${before} to ${state.data}` : "changed no data";

  const certain = certainVersion(axes);
  const unchanged =
    before === undefined ||
    (certain === before && (record === "recorded" || (record === "unknown" && !isMoving(source))));
  const saw = note === undefined ? "no note" : (named ?? note);
  return [
    ...((refused || changed || state.snapshots > 0) && named?.startsWith("db") !== true
      ? [`the command ${did}, and the preview had ${saw}`]
      : []),
    ...(stated !== undefined && did !== `moved ${stated}`
      ? [`the preview said ${saw}, and the command ${did}`]
      : []),
    ...(unchanged && note !== undefined ? [`nothing can change, and the preview had ${saw}`] : []),
  ];
};

const cases = (["mariadb", "postgres"] as const).flatMap((family) =>
  sources.flatMap((source) =>
    operations.flatMap((operation) =>
      policies.flatMap((policy) =>
        locals.flatMap((local) =>
          records.flatMap((record) =>
            disks.map((disk): Case => ({ family, source, operation, policy, local, record, disk })),
          ),
        ),
      ),
    ),
  ),
);

describe("a preview names every database whose data the command changes or refuses", () => {
  for (const family of ["mariadb", "postgres"] as const)
    test.each(sources)(
      `${FAMILY[family].label} from %s`,
      async (source) => {
        const group = cases.filter(
          (axes) =>
            axes.family === family &&
            axes.source === source &&
            impossible(axes) === undefined &&
            repeats(axes) === undefined,
        );
        expect(group.length).toBeGreaterThan(0);
        const wrong = await Effect.runPromise(
          Effect.forEach(
            group,
            (axes) =>
              Effect.promise(() => judge(axes).catch((cause) => [`the command failed: ${cause}`])).pipe(
                Effect.map((mismatches) => mismatches.map((mismatch) => `${nameOf(axes)}: ${mismatch}`)),
              ),
            { concurrency: 16 },
          ),
        );
        expect(wrong.flat()).toEqual([]);
      },
      60_000,
    );
});
