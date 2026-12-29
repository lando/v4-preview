import { expect, test } from "bun:test";
import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  PortablePath,
  ServiceName,
  type ServicePlan,
  SnapshotInfo,
  planAppIdentity,
} from "@lando/sdk/schema";
import { EnvironmentValueResolver, RuntimeProvider, RuntimeProviderRegistry } from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeExecutableAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { DateTime, Effect } from "effect";
import { validateCheckpointServer } from "../src/checkpoint-server.ts";
import { checkpointMember } from "../src/checkpoint-target.ts";

const service = ServiceName.make("db");
const store = "worktree_db_data";
const planFor = (input: {
  readonly type: string;
  readonly image: string;
  readonly target: string;
  readonly dataVersion?: ServicePlan["dataVersion"];
}) =>
  makeExecutableAppPlanFixture({
    root: AbsolutePath.make("/worktree"),
    id: AppId.make("worktree"),
    stores: [{ name: store, kind: "data", scope: "app" }],
    services: {
      [service]: makeServicePlanFixture({
        name: service,
        type: input.type,
        mounts: [{ type: "volume", target: PortablePath.make(input.target), store, readOnly: false }],
        artifact: { kind: "ref", ref: input.image },
        ...(input.dataVersion === undefined ? {} : { dataVersion: input.dataVersion }),
      }),
    },
  });
const mysql = planFor({
  type: "mysql:8.0",
  image: "mysql:8.0.46",
  target: "/var/lib/mysql",
  dataVersion: {
    label: "MySQL",
    target: PortablePath.make("/var/lib/mysql"),
    refusals: [],
    series: {
      imageVersion: { env: "MYSQL_VERSION", pattern: String.raw`^(\d+\.\d+)` },
      depth: 2,
      records: [],
      upgrade: "in-place",
    },
  },
});
const mongodb = planFor({
  type: "mongodb:8",
  image: "mongo:8",
  target: "/data/db",
  dataVersion: {
    label: "MongoDB",
    target: PortablePath.make("/data/db"),
    refusals: [
      {
        direction: "incompatible",
        pattern: "Invalid featureCompatibilityVersion",
        exitCodes: [62],
        hint: "Upgrade through each required intermediate series.",
      },
    ],
  },
});
const mssql = planFor({
  type: "mssql:2022",
  image: "mcr.microsoft.com/mssql/server:2022-latest",
  target: "/var/opt/mssql",
});
const mysqlWithoutProbe = planFor({
  type: "mysql:8.0",
  image: "mysql:8.0.46",
  target: "/var/lib/mysql",
  dataVersion: {
    label: "MySQL",
    target: PortablePath.make("/var/lib/mysql"),
    refusals: [],
    series: { depth: 2, records: [], upgrade: "in-place" },
  },
});

const sourceImage = `sha256:${"1".repeat(64)}`;
const differentImage = `sha256:${"2".repeat(64)}`;

const validate = (input: {
  readonly plan?: ReturnType<typeof planFor>;
  readonly family: string;
  readonly version?: string | undefined;
  readonly imageVersion?: string;
  readonly imageId?: string | undefined;
  readonly sourceImageId?: string;
}) => {
  const { plan = mysql, family, version, imageVersion, imageId, sourceImageId = sourceImage } = input;
  return Effect.gen(function* () {
    const request = {
      plan,
      service,
      store,
      seed: true,
      snapshot: SnapshotInfo.make({
        id: "checkpoint-member",
        owner: planAppIdentity({ root: AbsolutePath.make("/source") }),
        store: { app: AppId.make("source"), store: "source_db_data" },
        digest: "sha256:test",
        sizeBytes: 12,
        createdAt: DateTime.makeUnsafe("2026-09-11T00:00:00Z"),
        metadata: {
          service,
          family,
          ...(version === undefined ? {} : { version }),
          imageIdentity: sourceImageId,
          volumeInstanceId: "source-volume",
          recoveryReason: "manual",
        },
      }),
    } as const;
    const member = yield* checkpointMember(request);
    if (member.kind !== "sql") return yield* Effect.die("Expected the planned SQL participant.");
    yield* validateCheckpointServer(request, member);
  }).pipe(
    Effect.provideService(EnvironmentValueResolver, {
      openSession: () => Effect.die("Seed admission must not query a database."),
    }),
    Effect.provideService(RuntimeProviderRegistry, makeTestRuntimeProviderRegistry()),
    Effect.provideService(RuntimeProvider, {
      ...TestRuntimeProvider,
      inspect: () => Effect.die("The worktree has not started a database container yet."),
      locateVolume: () => Effect.die("Compatibility is checked before target volume creation."),
      pullArtifact: ({ ref }) =>
        Effect.succeed({
          providerId: plan.provider,
          ref,
          ...(imageId === undefined ? {} : { imageId }),
          ...(imageVersion === undefined ? {} : { env: { MYSQL_VERSION: imageVersion } }),
        }),
    }),
    Effect.runPromise,
  );
};

test("validates a compatible SQL checkpoint before the worktree database exists", async () => {
  await expect(
    validate({ family: "mysql", version: "8.0.46", imageVersion: "8.0.46", imageId: sourceImage }),
  ).resolves.toBeUndefined();
  await expect(
    validate({ family: "mysql", version: "8.0.46", imageVersion: "8.0.46", imageId: "1".repeat(64) }),
  ).resolves.toBeUndefined();
});

test.each([
  ["different family", "mariadb", "8.0.46", "8.0.46", sourceImage],
  ["different series", "mysql", "8.4.1", "8.0.46", sourceImage],
  ["unstated image series", "mysql", "8.0.46", "", sourceImage],
  ["different image in the same series", "mysql", "8.0.46", "8.0.47", differentImage],
  ["unobserved target image", "mysql", "8.0.46", "8.0.46", undefined],
  ["unobserved source version", "mysql", undefined, "8.0.46", sourceImage],
])("refuses checkpoint seed with %s", async (_reason, family, version, imageVersion, imageId) => {
  await expect(validate({ family, version, imageVersion, imageId })).rejects.toBeInstanceOf(
    SqlRecoveryUnavailableError,
  );
});

test.each([
  { plan: mongodb, family: "mongodb", version: "8.0.12", imageId: "1".repeat(64) },
  { plan: mssql, family: "mssql", version: "16.0.4185.3", imageId: sourceImage },
])("accepts exact image and observed version without a series declaration: $family", async (input) => {
  await expect(validate(input)).resolves.toBeUndefined();
});

test.each([
  { reason: "missing server version", version: undefined },
  { reason: "malformed server version", version: "latest" },
  { reason: "server version from another family", version: "8.0.12-MariaDB" },
  { reason: "different family", family: "mssql" },
  { reason: "unobserved target image", imageId: undefined },
  { reason: "different immutable image", imageId: differentImage },
  { reason: "matching mutable references", sourceImageId: "mongo:8", imageId: "mongo:8" },
  { reason: "matching empty image IDs", sourceImageId: "", imageId: "sha256:" },
])("refuses no-series checkpoint seed with $reason", async ({ reason: _reason, ...override }) => {
  await expect(
    validate({ plan: mongodb, family: "mongodb", version: "8.0.12", imageId: sourceImage, ...override }),
  ).rejects.toBeInstanceOf(SqlRecoveryUnavailableError);
});

test("refuses a declared series without target evidence even when images match", async () => {
  await expect(
    validate({ plan: mysqlWithoutProbe, family: "mysql", version: "8.0.46", imageId: sourceImage }),
  ).rejects.toBeInstanceOf(SqlRecoveryUnavailableError);
});
