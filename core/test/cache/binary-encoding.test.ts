import { describe, expect, test } from "bun:test";
import { type BinaryLike, createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { deserialize, serialize } from "node:v8";
import {
  AbsolutePath,
  AppId,
  type CurrentExecutableAppPlan,
  PortNumber,
  ProviderId,
  ServiceName,
} from "@lando/core/schema";
import type { CacheService } from "@lando/core/services";
import {
  APP_PLAN_CACHE_HEADER_BYTES,
  APP_PLAN_CACHE_MAGIC,
  APP_PLAN_CACHE_SCHEMA_VERSION,
  readCachedAppPlan,
  writeCachedAppPlan,
} from "@lando/engine/cache/app-plan";
import {
  APP_COMMAND_MAGIC,
  COMMAND_INDEX_HEADER_BYTES,
  COMMAND_INDEX_SCHEMA_VERSION,
  commandEnvironmentHash,
  decodeAppCommandIndex,
  encodeAppCommandIndex,
} from "@lando/engine/cache/command-index";
import { appPlanCachePath } from "@lando/engine/cache/paths";
import * as AppCacheService from "@lando/engine/cache/service";
import { DateTime, Effect } from "effect";

const fixtureRoot = resolve(import.meta.dirname, "fixtures", "binary-cache");

const appCommandPayload = {
  schemaVersion: Number(COMMAND_INDEX_SCHEMA_VERSION),
  landoVersion: "0.0.0",
  appName: "fixture-app",
  services: ["appserver"],
  sourceFile: "/workspace/fixture-app/.lando.yml",
  sourceProjectFiles: [],
  sourceEnvironment: {
    _tag: "Names" as const,
    names: [],
    hash: commandEnvironmentHash({ _tag: "Names", names: [] }, {}),
  },
  sourceMtimeMs: 1_700_000_000_000,
  sourceSize: 128,
  versionConstraints: [],
  generatedAtMs: 1_700_000_100_000,
  entries: [
    {
      id: "fixture:task",
      summary: "Fixture task",
      _tag: "Ready" as const,
      sourceKind: "tooling" as const,
      visibility: "public" as const,
      input: emptyToolingInput(),
      service: "appserver",
    },
  ],
};

const appPlanFixture: CurrentExecutableAppPlan = {
  events: {},
  valueModel: 1,
  id: AppId.make("fixture-app"),
  name: "fixture-app",
  slug: "fixture-app",
  root: AbsolutePath.make("/workspace/fixture-app"),
  provider: ProviderId.make("lando"),
  primaryService: ServiceName.make("web"),
  services: {
    [ServiceName.make("web")]: {
      name: ServiceName.make("web"),
      type: "nginx",
      provider: ProviderId.make("lando"),
      environment: {},
      processUser: { source: "image" },
      mounts: [],
      endpoints: [],
      plannedPort: PortNumber.make(80),
      dotenv: { file: ".env", values: { DB_HOST: "database" } },
      routes: [],
      dependsOn: [],
      hostAliases: [],
      metadata: {
        resolvedAt: DateTime.makeUnsafe("2026-05-20T00:00:00Z"),
        source: "/workspace/fixture-app/.lando.yml",
        runtime: 4,
      },
      projectUser: { name: "nginx", uid: 101, gid: 101 },
      extensions: {},
    },
  },
  routes: [],
  stores: [],
  fileSync: [],
  metadata: {
    resolvedAt: DateTime.makeUnsafe("2026-05-20T00:00:00Z"),
    source: "/workspace/fixture-app/.lando.yml",
    runtime: 4,
  },
  extensions: {},
};

const sha256 = (payload: BinaryLike): Buffer => createHash("sha256").update(payload).digest();

const expectMagic = (bytes: Uint8Array, magic: Uint8Array): void => {
  for (let i = 0; i < magic.byteLength; i++) {
    expect(bytes[i]).toBe(magic[i] as number);
  }
};

const writeWithCache = <A>(effect: Effect.Effect<A, unknown, CacheService>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(AppCacheService.layer)));

const appPlanFixtureLocation = {
  appName: "fixture-app",
  appRoot: "/workspace/fixture-app",
  key: "fixture-key",
} as const;

const writeAppPlanFixture = (cacheRoot: string): Promise<string> =>
  writeWithCache(
    writeCachedAppPlan({
      cacheRoot,
      ...appPlanFixtureLocation,
      plan: appPlanFixture,
      now: () => 1_700_000_300_000,
    }),
  );

const makeAppPlanBytes = async (): Promise<Buffer> => {
  const cacheRoot = await mkdtemp(join(tmpdir(), "lando-app-plan-fixture-"));
  try {
    return await readFile(await writeAppPlanFixture(cacheRoot));
  } finally {
    await rm(cacheRoot, { recursive: true, force: true });
  }
};

const makeFixtureBytes = async (name: string): Promise<Buffer> => {
  switch (name) {
    case "app-command":
      return Buffer.from(encodeAppCommandIndex(appCommandPayload));
    case "app-plan":
      return makeAppPlanBytes();
    default:
      throw new Error(`Unknown fixture ${name}`);
  }
};

describe("binary cache encoding policy", () => {
  const commandCases = [
    {
      name: "app-command",
      magic: APP_COMMAND_MAGIC,
      version: COMMAND_INDEX_SCHEMA_VERSION,
      fixture: "app-command-v26.bin",
      previousFixtures: [
        "app-command-v25.bin",
        "app-command-v24.bin",
        "app-command-v23.bin",
        "app-command-v22.bin",
        "app-command-v21.bin",
        "app-command-v20.bin",
        "app-command-v19.bin",
        "app-command-v18.bin",
        "app-command-v17.bin",
        "app-command-v16.bin",
        "app-command-v15.bin",
        "app-command-v14.bin",
        "app-command-v13.bin",
        "app-command-v12.bin",
        "app-command-v11.bin",
        "app-command-v9.bin",
        "app-command-v8.bin",
        "app-command-v7.bin",
        "app-command-v6.bin",
        "app-command-v5.bin",
        "app-command-v4.bin",
        "app-command-v3.bin",
        "app-command-v2.bin",
      ],
      decode: decodeAppCommandIndex,
    },
  ] as const;

  for (const cache of commandCases) {
    test.each([...cache.previousFixtures])(
      `${cache.name} rejects schema fixture %s`,
      async (previousFixture) => {
        const fixture = await readFile(join(fixtureRoot, previousFixture));
        expect(cache.decode(fixture)).toBeNull();
      },
    );

    test(`${cache.name} fixture matches the encoder output`, async () => {
      const encoded = await makeFixtureBytes(cache.name);
      const fixture = await readFile(join(fixtureRoot, cache.fixture));
      expect(encoded).toEqual(fixture);
    });

    test(`${cache.name} writes magic and schema version in the binary header`, async () => {
      const bytes = await makeFixtureBytes(cache.name);
      expectMagic(bytes, cache.magic);
      expect(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(4, true)).toBe(
        cache.version,
      );
      expect(cache.decode(bytes)).not.toBeNull();
    });

    test(`${cache.name} ignores unknown header and payload schema versions`, async () => {
      const bytes = Buffer.from(await makeFixtureBytes(cache.name));
      new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setBigUint64(4, 999n, true);
      expect(cache.decode(bytes)).toBeNull();

      const original = cache.decode(await makeFixtureBytes(cache.name));
      expect(original).not.toBeNull();
      const rewritten = Buffer.concat([
        Buffer.from((await makeFixtureBytes(cache.name)).subarray(0, COMMAND_INDEX_HEADER_BYTES)),
        serialize({ ...original, schemaVersion: 999 }),
      ]);
      expect(cache.decode(rewritten)).toBeNull();
    });
  }

  test("app-plan fixture matches the encoder output", async () => {
    expect(await makeAppPlanBytes()).toEqual(
      await readFile(join(fixtureRoot, `app-plan-v${APP_PLAN_CACHE_SCHEMA_VERSION}.bin`)),
    );
  });

  test("app-plan reuses the realized worker mapping for the same cache key", async () => {
    const cacheRoot = await mkdtemp(join(tmpdir(), "lando-mapped-app-plan-"));
    try {
      await writeAppPlanFixture(cacheRoot);
      const cached = await Effect.runPromise(readCachedAppPlan({ cacheRoot, ...appPlanFixtureLocation }));
      expect(cached?.services[ServiceName.make("web")]?.projectUser).toEqual({
        name: "nginx",
        uid: 101,
        gid: 101,
      });
    } finally {
      await rm(cacheRoot, { recursive: true, force: true });
    }
  });

  test("app-plan writes magic, schema version, and payload checksum in the binary header", async () => {
    const bytes = await makeAppPlanBytes();
    expectMagic(bytes, APP_PLAN_CACHE_MAGIC);
    expect(Buffer.from(bytes).readBigUInt64BE(4)).toBe(APP_PLAN_CACHE_SCHEMA_VERSION);
    expect(Array.from(Buffer.from(bytes).subarray(12, APP_PLAN_CACHE_HEADER_BYTES))).toEqual(
      Array.from(sha256(bytes.subarray(APP_PLAN_CACHE_HEADER_BYTES))),
    );
  });

  test("app-plan ignores unknown header and payload schema versions", async () => {
    const cacheRoot = join(tmpdir(), `lando-app-plan-version-${crypto.randomUUID()}`);
    const path = appPlanCachePath(cacheRoot, "fixture-app", "/workspace/fixture-app");

    const unknownHeader = Buffer.from(await makeAppPlanBytes());
    unknownHeader.writeBigUInt64BE(999n, 4);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, unknownHeader);
    expect(
      await Effect.runPromise(
        readCachedAppPlan({
          cacheRoot,
          appName: "fixture-app",
          appRoot: "/workspace/fixture-app",
          key: "fixture-key",
        }),
      ),
    ).toBeNull();

    const payloadVersion = Buffer.from(await makeAppPlanBytes());
    const body = Buffer.from(
      serialize({ ...deserialize(payloadVersion.subarray(APP_PLAN_CACHE_HEADER_BYTES)), schemaVersion: 999 }),
    );
    const header = Buffer.from(payloadVersion.subarray(0, APP_PLAN_CACHE_HEADER_BYTES));
    sha256(body).copy(header, 12);
    await writeFile(path, Buffer.concat([header, body]));
    expect(
      await Effect.runPromise(
        readCachedAppPlan({
          cacheRoot,
          appName: "fixture-app",
          appRoot: "/workspace/fixture-app",
          key: "fixture-key",
        }),
      ),
    ).toBeNull();
  });
});

import { emptyToolingInput } from "../_support/tooling-input.ts";
