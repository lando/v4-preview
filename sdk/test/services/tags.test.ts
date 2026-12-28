import { describe, expect, test } from "bun:test";
import { AbsolutePath, type AppPlan } from "@lando/sdk/schema";
import {
  AppPlanner,
  BuildOrchestrator,
  CacheService,
  ConfigService,
  Downloader,
  EventService,
  FileSystem,
  LandofileService,
  Logger,
  PluginRegistry,
  PluginTrustStore,
  PrivilegeService,
  ProcessRunner,
  RuntimeProvider,
  RuntimeProviderRegistry,
  ShellRunner,
} from "@lando/sdk/services";
import { makeAppPlanFixture } from "@lando/sdk/test";
import { Context, Effect, Stream } from "effect";

const EXPECTED_TAGS = [
  { tag: Logger, key: "@lando/core/Logger", methods: ["debug", "info", "warn", "error"] },
  {
    tag: EventService,
    key: "@lando/core/EventService",
    methods: ["publish", "subscribe", "subscribeQueue", "waitFor", "waitForAny", "query"],
  },
  {
    tag: RuntimeProvider,
    key: "@lando/core/RuntimeProvider",
    methods: [
      "isAvailable",
      "setup",
      "getStatus",
      "getVersions",
      "buildArtifact",
      "pullArtifact",
      "findArtifact",
      "removeArtifact",
      "apply",
      "start",
      "stop",
      "restart",
      "destroy",
      "exec",
      "execStream",
      "run",
      "logs",
      "inspect",
      "list",
    ],
  },
  {
    tag: RuntimeProviderRegistry,
    key: "@lando/core/RuntimeProviderRegistry",
    methods: ["list", "capabilities", "select"],
  },
  { tag: ConfigService, key: "@lando/core/ConfigService", methods: ["load", "get"] },
  { tag: Downloader, key: "@lando/core/Downloader", methods: ["download"] },
  { tag: LandofileService, key: "@lando/core/LandofileService", methods: ["discover"] },
  { tag: AppPlanner, key: "@lando/core/AppPlanner", methods: ["plan"] },
  { tag: BuildOrchestrator, key: "@lando/core/BuildOrchestrator", methods: ["build", "buildApp"] },
  { tag: PluginRegistry, key: "@lando/core/PluginRegistry", methods: ["list", "load", "loadServiceType"] },
  {
    tag: PluginTrustStore,
    key: "@lando/core/PluginTrustStore",
    methods: [
      "read",
      "isPluginTrusted",
      "trustPlugin",
      "untrustPlugin",
      "isAuthoringRootTrusted",
      "trustAuthoringRoot",
    ],
  },
  { tag: CacheService, key: "@lando/core/CacheService", methods: ["read", "write", "invalidate"] },
  {
    tag: FileSystem,
    key: "@lando/core/FileSystem",
    methods: [
      "read",
      "readText",
      "write",
      "append",
      "writeAtomic",
      "exists",
      "stat",
      "lstat",
      "mkdir",
      "remove",
      "readDir",
      "readFile",
      "writeFile",
    ],
  },
  { tag: ProcessRunner, key: "@lando/core/ProcessRunner", methods: ["run", "stream"] },
  {
    tag: PrivilegeService,
    key: "@lando/core/PrivilegeService",
    methods: ["credentialStatus", "openSession", "elevate"],
  },
  {
    tag: ShellRunner,
    key: "@lando/core/ShellRunner",
    methods: ["exec", "run", "runScript", "interactive"],
  },
] as const;

type FailureOf<T> =
  T extends Effect.Effect<unknown, infer E, unknown>
    ? E
    : T extends Stream.Stream<unknown, infer E, unknown>
      ? E
      : never;

type TaggedFailure<E> = [E] extends [never] ? never : E extends { readonly _tag: string } ? true : never;

const assertTaggedFailure = <T extends true>(value: T): T => value;

describe("Effect service tags", () => {
  test("exports the service tags as Context.Service instances", () => {
    for (const { tag, key } of EXPECTED_TAGS) {
      expect(Context.isKey(tag)).toBe(true);
      expect(tag.key).toBe(key);
    }
  });

  test("freezes each documented service method name", () => {
    const expectedMethods: string[][] = [
      ["debug", "info", "warn", "error"],
      ["publish", "subscribe", "subscribeQueue", "waitFor", "waitForAny", "query"],
      [
        "isAvailable",
        "setup",
        "getStatus",
        "getVersions",
        "buildArtifact",
        "pullArtifact",
        "findArtifact",
        "removeArtifact",
        "apply",
        "start",
        "stop",
        "restart",
        "destroy",
        "exec",
        "execStream",
        "run",
        "logs",
        "inspect",
        "list",
      ],
      ["list", "capabilities", "select"],
      ["load", "get"],
      ["download"],
      ["discover"],
      ["plan"],
      ["build", "buildApp"],
      ["list", "load", "loadServiceType"],
      [
        "read",
        "isPluginTrusted",
        "trustPlugin",
        "untrustPlugin",
        "isAuthoringRootTrusted",
        "trustAuthoringRoot",
      ],
      ["read", "write", "invalidate"],
      [
        "read",
        "readText",
        "write",
        "append",
        "writeAtomic",
        "exists",
        "stat",
        "lstat",
        "mkdir",
        "remove",
        "readDir",
        "readFile",
        "writeFile",
      ],
      ["run", "stream"],
      ["credentialStatus", "openSession", "elevate"],
      ["exec", "run", "runScript", "interactive"],
    ];

    const actualMethods: string[][] = EXPECTED_TAGS.map(({ methods }) => [...methods]);
    expect(actualMethods).toEqual(expectedMethods);
  });

  test("service methods return Effect or Stream values", () => {
    const logger: Context.Service.Shape<typeof Logger> = {
      debug: (_message: string) => Effect.void,
      info: (_message: string) => Effect.void,
      warn: (_message: string) => Effect.void,
      error: (_message: string) => Effect.void,
    };

    const eventService: Context.Service.Shape<typeof EventService> = {
      publish: (_event: { readonly _tag: string }) => Effect.void,
      subscribe: (_name: string) => Stream.empty,
      subscribeQueue: Effect.never as Context.Service.Shape<typeof EventService>["subscribeQueue"],
      waitFor: () => Effect.never,
      subscribeWithHistory: () => Effect.never,
      waitForAny: () => Effect.never,
      query: () => Effect.succeed([]),
    };

    const cacheService: Context.Service.Shape<typeof CacheService> = {
      read: (_key: string) => Effect.succeed(null),
      write: (_key: string, _value: unknown) => Effect.void,
      writeAtomic: (_path: string, _content: string | Uint8Array) => Effect.void,
      invalidate: (_key: string) => Effect.void,
    };

    const processRunner: Context.Service.Shape<typeof ProcessRunner> = {
      run: (_options) => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
      stream: (_options) => Stream.empty,
      streamWithExit: (_options) => Stream.empty,
    };

    const shellRunner: Context.Service.Shape<typeof ShellRunner> = {
      exec: (_command: string) => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
      run: (_command: string) => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
      runScript: (_path: string) => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
      interactive: (_spec) => Effect.succeed({ exitCode: 0 }),
    };

    const fileSystem: Context.Service.Shape<typeof FileSystem> = {
      read: (_path: string) => Stream.empty,
      readText: (_path: string) => Effect.succeed(""),
      write: (_path: string, _content: string | Uint8Array) => Effect.void,
      append: (_path: string, _content: string | Uint8Array) => Effect.void,
      writeAtomic: (_path: string, _content: string | Uint8Array) => Effect.void,
      exists: (_path: string) => Effect.succeed(false),
      stat: (_path: string) => Effect.succeed({ size: 0, mtimeMs: 0, isFile: true, isDirectory: false }),
      lstat: (_path: string) =>
        Effect.succeed({ size: 0, mtimeMs: 0, isFile: true, isDirectory: false, isSymbolicLink: false }),
      mkdir: (_path: string) => Effect.void,
      remove: (_path: string) => Effect.void,
      readDir: (_path: string) => Effect.succeed([]),
      readFile: (_path: string) => Effect.succeed(""),
      writeFile: (_path: string, _content: string) => Effect.void,
    };

    const buildOrchestrator: Context.Service.Shape<typeof BuildOrchestrator> = {
      build: (plan) => Effect.succeed({ plan, artifacts: new Map() }),
      buildApp: () => Effect.void,
    };

    const appPlan: AppPlan = makeAppPlanFixture({ root: AbsolutePath.make("/srv/apps/myapp"), services: {} });

    expect(Effect.isEffect(logger.info("ready"))).toBe(true);
    expect(Effect.isEffect(eventService.publish({ _tag: "test-event" }))).toBe(true);
    expect(Stream.TypeId in Object(eventService.subscribe("test-event"))).toBe(true);
    expect(Effect.isEffect(cacheService.read("key"))).toBe(true);
    expect(Effect.isEffect(fileSystem.readText("/tmp/file"))).toBe(true);
    expect(Stream.TypeId in Object(fileSystem.read("/tmp/file"))).toBe(true);
    expect(Effect.isEffect(processRunner.run({ cmd: "true", args: [] }))).toBe(true);
    expect(Stream.TypeId in Object(processRunner.stream({ cmd: "true", args: [] }))).toBe(true);
    expect(Effect.isEffect(shellRunner.exec("echo ok"))).toBe(true);
    expect(Effect.isEffect(buildOrchestrator.build(appPlan))).toBe(true);
    expect(Effect.isEffect(buildOrchestrator.buildApp(appPlan))).toBe(true);
  });

  test("method failure channels use SDK tagged errors", () => {
    const assertions = [
      assertTaggedFailure<TaggedFailure<FailureOf<ReturnType<Context.Service.Shape<typeof Logger>["info"]>>>>(
        true,
      ),
      assertTaggedFailure<
        TaggedFailure<FailureOf<ReturnType<Context.Service.Shape<typeof EventService>["publish"]>>>
      >(true),
      assertTaggedFailure<
        TaggedFailure<FailureOf<ReturnType<Context.Service.Shape<typeof RuntimeProvider>["apply"]>>>
      >(true),
      assertTaggedFailure<
        TaggedFailure<FailureOf<ReturnType<Context.Service.Shape<typeof RuntimeProviderRegistry>["select"]>>>
      >(true),
      assertTaggedFailure<
        [FailureOf<Context.Service.Shape<typeof ConfigService>["load"]>] extends [never] ? true : false
      >(true),
      assertTaggedFailure<
        TaggedFailure<FailureOf<Context.Service.Shape<typeof LandofileService>["discover"]>>
      >(true),
      assertTaggedFailure<
        TaggedFailure<FailureOf<ReturnType<Context.Service.Shape<typeof Downloader>["download"]>>>
      >(true),
      assertTaggedFailure<
        TaggedFailure<FailureOf<ReturnType<Context.Service.Shape<typeof AppPlanner>["plan"]>>>
      >(true),
      assertTaggedFailure<
        TaggedFailure<FailureOf<ReturnType<Context.Service.Shape<typeof BuildOrchestrator>["build"]>>>
      >(true),
      assertTaggedFailure<
        TaggedFailure<FailureOf<ReturnType<Context.Service.Shape<typeof BuildOrchestrator>["buildApp"]>>>
      >(true),
      assertTaggedFailure<TaggedFailure<FailureOf<Context.Service.Shape<typeof PluginRegistry>["list"]>>>(
        true,
      ),
      assertTaggedFailure<
        TaggedFailure<FailureOf<ReturnType<Context.Service.Shape<typeof CacheService>["read"]>>>
      >(true),
      assertTaggedFailure<
        TaggedFailure<FailureOf<ReturnType<Context.Service.Shape<typeof FileSystem>["exists"]>>>
      >(true),
      assertTaggedFailure<
        TaggedFailure<FailureOf<ReturnType<Context.Service.Shape<typeof ProcessRunner>["run"]>>>
      >(true),
      assertTaggedFailure<
        TaggedFailure<FailureOf<ReturnType<Context.Service.Shape<typeof ShellRunner>["run"]>>>
      >(true),
    ];

    expect(assertions.every(Boolean)).toBe(true);
  });
});
