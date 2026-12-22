import { describe, expect, test } from "bun:test";
import { chmod, mkdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ConfigService, Downloader, InteractionService, RuntimeProviderRegistry } from "@lando/core/services";
import {
  TestRuntimeProvider,
  makeTestDownloader,
  makeTestInteractionService,
  makeTestRuntimeProviderRegistry,
} from "@lando/core/testing";
import { runRootPrivacyCli } from "@lando/engine/host/root-privacy-repair";
import { GlobalConfigSources } from "@lando/engine/services/config";
import * as BunFileSystem from "@lando/engine/services/file-system";
import { layerWith as httpClientLayerWith } from "@lando/http-client/live";
import { makeLandoPaths } from "@lando/paths";
import { safeTempBase } from "@lando/paths/testing";
import { MessageWarnEvent } from "@lando/sdk/events";
import { GlobalConfig, ProviderId } from "@lando/sdk/schema";
import {
  EventService,
  FileSystem,
  type HostChangeApplier,
  PathsService,
  PrivilegeService,
  ProcessRunner,
} from "@lando/sdk/services";
import { makeTestPrivilegeService } from "@lando/sdk/test";
import { type Context, Effect, Exit, Layer, Schema, Stream } from "effect";
import { setupSpec } from "../../src/cli/command-specs/meta-setup.ts";
import { databaseAdminSeedRootDoctor } from "../../src/cli/commands/doctor-database-admin-seed.ts";
import { webReportStorageDoctor } from "../../src/cli/commands/doctor-web-report-storage.ts";
import { applyLandoRootsPrivacy } from "../../src/cli/commands/setup/setup-lando-roots.ts";
import {
  REPAIR_ROOT_PRIVACY,
  planRootPrivacyRepair,
} from "../../src/cli/host-changes/root-privacy-change.ts";
import { CliInvocation, processInvocationDefaults } from "../../src/runtime/invocation-context.ts";

const ASKS = "Run `lando doctor --fix` or `lando setup` (Lando asks before changing these permissions)";
const temp = safeTempBase();
const uid = process.getuid?.() ?? 1000;
const modeOf = (path: string) => stat(path).then((value) => value.mode & 0o777);

const siteFor = async () => {
  const home = await realpath(await temp.mkdtemp("lando-setup-privacy-"));
  const env = { HOME: home, GIT_CONFIG_GLOBAL: join(home, "gitconfig") };
  const paths = makeLandoPaths({ env, platform: "linux", sources: { user: false, env: false } });
  const { userDataRoot: data, userCacheRoot: cache, userConfRoot: conf } = paths.roots;
  for (const directory of [
    home,
    dirname(data),
    dirname(dirname(data)),
    dirname(cache),
    dirname(conf),
    data,
    cache,
    conf,
  ]) {
    await mkdir(directory, { recursive: true, mode: 0o755 });
  }
  await writeFile(env.GIT_CONFIG_GLOBAL, "[core]\n\texcludesFile =\n");
  for (const directory of [dirname(data), dirname(dirname(data)), dirname(cache), dirname(conf)])
    await chmod(directory, 0o755);
  await chmod(data, 0o777);
  await chmod(cache, 0o700);
  await chmod(conf, 0o700);
  const reports = join(cache, "web-reports");
  await mkdir(reports, { mode: 0o700 });
  await chmod(reports, 0o755);
  return { home, env, paths, data, cache, conf, reports };
};

const okProbeFetch = ((_input: string | URL | Request, init?: unknown) => {
  void init;
  return Promise.resolve(new Response(null, { status: 204 }));
}) as unknown as typeof fetch;

const privacyRunner = (result?: {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}) => {
  const calls: Array<ReadonlyArray<string>> = [];
  const service = ProcessRunner.of({
    run: (options) =>
      Effect.sync(() => {
        const argv = [options.cmd, ...options.args];
        calls.push(argv);
        const index = argv.indexOf("__internal:repair-root-privacy");
        if (index === -1) return { exitCode: 127, stdout: "", stderr: "unexpected command" };
        if (result !== undefined) return result;
        const lines: string[] = [];
        const exitCode = runRootPrivacyCli(argv.slice(index + 1), (line) => lines.push(line));
        return { exitCode, stdout: lines.join(""), stderr: "" };
      }),
    stream: () => Stream.empty,
    streamWithExit: () => Stream.empty,
  });
  return { service, calls };
};

const eventRecorder = () => {
  const warnings: MessageWarnEvent[] = [];
  const service = EventService.of({
    publish: (event) =>
      Effect.sync(() => {
        if (Schema.is(MessageWarnEvent)(event)) warnings.push(event);
      }),
    subscribe: () => Stream.empty,
    subscribeQueue: Effect.die("unused subscription queue"),
    waitFor: () => Effect.die("unused event wait"),
    subscribeWithHistory: () => Effect.never,
    waitForAny: () => Effect.die("unused event wait"),
    query: () => Effect.succeed([]),
  });
  return { service, warnings };
};

const runSetup = async (options: {
  readonly site: Awaited<ReturnType<typeof siteFor>>;
  readonly runner: Context.Service.Shape<typeof ProcessRunner>;
  readonly flags: Readonly<Record<string, unknown>>;
  readonly fileSystem?: Context.Service.Shape<typeof FileSystem> | undefined;
  readonly privilege?: Context.Service.Shape<typeof PrivilegeService> | undefined;
  readonly eventService?: Context.Service.Shape<typeof EventService> | undefined;
  readonly interaction?: Context.Service.Shape<typeof InteractionService> | undefined;
}) => {
  const { site } = options;
  const provider = {
    ...TestRuntimeProvider,
    id: "lando",
    setup: () => Effect.void,
  };
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([ProviderId.make("lando")]),
    select: () => Effect.succeed(provider),
  });
  const config = Schema.decodeUnknownSync(GlobalConfig)({
    defaultProviderId: ProviderId.make("lando"),
    telemetry: { enabled: false },
    userDataRoot: site.data,
  });
  const downloader = Effect.runSync(makeTestDownloader());
  return Effect.runPromiseExit(
    setupSpec
      .run({
        installDir: "/opt/lando",
        flags: {
          "skip-proxy": true,
          "skip-install-ca": true,
          "skip-shell-integration": true,
          ...options.flags,
        },
      })
      .pipe(
        Effect.provideService(PathsService, site.paths),
        Effect.provideService(CliInvocation, {
          ...processInvocationDefaults,
          cwd: site.home,
          env: site.env,
        }),
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(GlobalConfigSources, {
              env: site.env,
              sources: { user: false, env: true },
            }),
            Layer.succeed(RuntimeProviderRegistry, registry),
            options.fileSystem === undefined
              ? BunFileSystem.layer
              : Layer.succeed(FileSystem, options.fileSystem),
            Layer.succeed(
              ConfigService,
              ConfigService.of({
                load: Effect.succeed(config),
                get: (key) => Effect.succeed(config[key]),
              }),
            ),
            Layer.succeed(Downloader, Downloader.of(downloader.service)),
            Layer.succeed(
              InteractionService,
              InteractionService.of(options.interaction ?? makeTestInteractionService().service),
            ),
            ...(options.eventService === undefined
              ? []
              : [Layer.succeed(EventService, options.eventService)]),
            ...(options.privilege === undefined ? [] : [Layer.succeed(PrivilegeService, options.privilege)]),
            Layer.succeed(ProcessRunner, options.runner),
            httpClientLayerWith({ fetch: okProbeFetch }),
          ),
        ),
      ),
  );
};

const rootOwnedSiteFor = async () => {
  const site = await siteFor();
  await chmod(site.data, 0o1777);
  const rootOwned = new Set([site.data]);
  const real = Effect.runSync(
    Effect.gen(function* () {
      return yield* FileSystem;
    }).pipe(Effect.provide(BunFileSystem.layer)),
  );
  const fileSystem = FileSystem.of({
    ...real,
    lstat: (path) =>
      Effect.map(real.lstat(path), (stat) => {
        if (rootOwned.has(path)) return { ...stat, uid: 0 };
        if (path === "/" || site.home.startsWith(`${path}/`))
          return { ...stat, uid: 0, mode: (stat.mode ?? 0) & ~0o022 };
        return stat;
      }),
  });
  const privilege = makeTestPrivilegeService({
    elevate: () =>
      Effect.sync(() => {
        rootOwned.clear();
        return { exitCode: 0, stdout: '{"changed":1,"skipped":[],"incomplete":[]}\n', stderr: "" };
      }),
  });
  return { ...site, rootOwned, fileSystem, privilege };
};

describe.skipIf(process.platform === "win32" || uid === 0 || temp.skipReason !== undefined)(
  "setup lando-roots privacy repair",
  () => {
    test("--yes tightens the default data root and web-reports and re-checks clean", async () => {
      const site = await siteFor();
      const runner = privacyRunner();
      const provider = {
        ...TestRuntimeProvider,
        id: "lando",
        setup: () => Effect.void,
      };
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("lando")]),
        select: () => Effect.succeed(provider),
      });
      const config = Schema.decodeUnknownSync(GlobalConfig)({
        defaultProviderId: ProviderId.make("lando"),
        telemetry: { enabled: false },
        userDataRoot: site.data,
      });
      const downloader = Effect.runSync(makeTestDownloader());
      try {
        const exit = await Effect.runPromiseExit(
          setupSpec
            .run({
              installDir: "/opt/lando",
              flags: {
                "skip-proxy": true,
                "skip-install-ca": true,
                "skip-shell-integration": true,
                yes: true,
                "no-interactive": true,
              },
            })
            .pipe(
              Effect.provideService(PathsService, site.paths),
              Effect.provideService(CliInvocation, {
                ...processInvocationDefaults,
                cwd: site.home,
                env: site.env,
              }),
              Effect.provide(
                Layer.mergeAll(
                  Layer.succeed(GlobalConfigSources, {
                    env: site.env,
                    sources: { user: false, env: true },
                  }),
                  Layer.succeed(RuntimeProviderRegistry, registry),
                  BunFileSystem.layer,
                  Layer.succeed(
                    ConfigService,
                    ConfigService.of({
                      load: Effect.succeed(config),
                      get: (key) => Effect.succeed(config[key]),
                    }),
                  ),
                  Layer.succeed(Downloader, Downloader.of(downloader.service)),
                  Layer.succeed(
                    InteractionService,
                    InteractionService.of(makeTestInteractionService().service),
                  ),
                  Layer.succeed(ProcessRunner, runner.service),
                  httpClientLayerWith({ fetch: okProbeFetch }),
                ),
              ),
            ),
        );

        if (Exit.isFailure(exit)) throw new Error(`expected setup to finish: ${String(exit.cause)}`);
        if (exit.value.dryRun) throw new Error("expected an applied result");
        expect(await modeOf(site.data)).toBe(0o755);
        expect(await modeOf(site.reports)).toBe(0o700);
        expect(exit.value.hostChanges.map(({ id, outcome }) => [String(id), outcome])).toContainEqual([
          "core:repair-root-privacy",
          "applied",
        ]);
        expect(runner.calls.length).toBeGreaterThan(0);
        expect(runner.calls[0]).toContain("__internal:repair-root-privacy");

        const seed = await Effect.runPromise(
          databaseAdminSeedRootDoctor((text) => text, {
            env: site.env,
            platform: "linux",
            invocation: ["/usr/local/bin/lando"],
          }).pipe(Effect.provideService(PathsService, site.paths)),
        );
        const web = await Effect.runPromise(
          webReportStorageDoctor((text) => text, {
            env: site.env,
            platform: "linux",
            invocation: ["/usr/local/bin/lando"],
          }).pipe(Effect.provideService(PathsService, site.paths)),
        );
        expect(seed.checks).toMatchObject([{ status: "pass" }]);
        expect(web.checks).toMatchObject([{ status: "pass" }]);
      } finally {
        await rm(site.home, { recursive: true, force: true });
      }
    });

    test("without --yes the recommended repair is skipped, setup succeeds, and the manual offer remains", async () => {
      const site = await siteFor();
      const runner = privacyRunner();
      const provider = {
        ...TestRuntimeProvider,
        id: "lando",
        setup: () => Effect.void,
      };
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("lando")]),
        select: () => Effect.succeed(provider),
      });
      const config = Schema.decodeUnknownSync(GlobalConfig)({
        defaultProviderId: ProviderId.make("lando"),
        telemetry: { enabled: false },
        userDataRoot: site.data,
      });
      const downloader = Effect.runSync(makeTestDownloader());
      try {
        const exit = await Effect.runPromiseExit(
          setupSpec
            .run({
              installDir: "/opt/lando",
              flags: {
                "skip-proxy": true,
                "skip-install-ca": true,
                "skip-shell-integration": true,
                "no-interactive": true,
              },
            })
            .pipe(
              Effect.provideService(PathsService, site.paths),
              Effect.provideService(CliInvocation, {
                ...processInvocationDefaults,
                cwd: site.home,
                env: site.env,
              }),
              Effect.provide(
                Layer.mergeAll(
                  Layer.succeed(GlobalConfigSources, {
                    env: site.env,
                    sources: { user: false, env: true },
                  }),
                  Layer.succeed(RuntimeProviderRegistry, registry),
                  BunFileSystem.layer,
                  Layer.succeed(
                    ConfigService,
                    ConfigService.of({
                      load: Effect.succeed(config),
                      get: (key) => Effect.succeed(config[key]),
                    }),
                  ),
                  Layer.succeed(Downloader, Downloader.of(downloader.service)),
                  Layer.succeed(
                    InteractionService,
                    InteractionService.of(makeTestInteractionService().service),
                  ),
                  Layer.succeed(ProcessRunner, runner.service),
                  httpClientLayerWith({ fetch: okProbeFetch }),
                ),
              ),
            ),
        );

        if (Exit.isFailure(exit)) throw new Error(`expected setup to finish: ${String(exit.cause)}`);
        expect(await modeOf(site.data)).toBe(0o777);
        expect(await modeOf(site.reports)).toBe(0o755);
        expect(runner.calls).toEqual([]);
        const seed = await Effect.runPromise(
          databaseAdminSeedRootDoctor((text) => text, {
            env: site.env,
            platform: "linux",
            invocation: ["/usr/local/bin/lando"],
          }).pipe(Effect.provideService(PathsService, site.paths)),
        );
        expect(seed.checks[0]).toMatchObject({ recovery: "automatic" });
        expect(seed.checks[0]?.solutions[0]?.description).toContain(ASKS);
      } finally {
        await rm(site.home, { recursive: true, force: true });
      }
    });

    test("--yes repairs a root-owned world-writable root and tightens its mode in one run", async () => {
      const site = await rootOwnedSiteFor();
      const runner = privacyRunner();
      try {
        const exit = await runSetup({
          site,
          runner: runner.service,
          fileSystem: site.fileSystem,
          privilege: site.privilege,
          flags: { yes: true, "no-interactive": true },
        });

        if (Exit.isFailure(exit)) throw new Error(`expected setup to finish: ${String(exit.cause)}`);
        if (exit.value.dryRun) throw new Error("expected an applied result");
        expect(await modeOf(site.data)).toBe(0o755);
        expect(exit.value.hostChanges.map(({ id, outcome }) => [String(id), outcome])).toEqual([
          ["core:repair-root-ownership", "applied"],
          ["core:repair-root-privacy", "applied"],
        ]);
        expect(runner.calls.some((argv) => argv.includes("__internal:repair-root-privacy"))).toBe(true);
      } finally {
        await rm(site.home, { recursive: true, force: true });
      }
    });

    test("the dry run lists both the ownership repair and the root-owned privacy target", async () => {
      const site = await rootOwnedSiteFor();
      const runner = privacyRunner();
      try {
        const exit = await runSetup({
          site,
          runner: runner.service,
          fileSystem: site.fileSystem,
          privilege: site.privilege,
          flags: { "dry-run": true, "no-interactive": true },
        });

        if (Exit.isFailure(exit)) throw new Error(`expected setup to plan: ${String(exit.cause)}`);
        if (!exit.value.dryRun) throw new Error("expected a dry run");
        expect(exit.value.changes.map(({ change }) => String(change.id))).toEqual([
          "core:repair-root-ownership",
          "core:repair-root-privacy",
        ]);
        const privacy = exit.value.changes.find(
          ({ change }) => String(change.id) === "core:repair-root-privacy",
        );
        expect(privacy?.change.details?.paths).toContain(site.data);
        expect(privacy?.change.steps[0]?.argv).toContainEqual(
          expect.stringMatching(new RegExp(`^go-w:\\d+:\\d+:${site.data.replaceAll(".", "\\.")}$`, "u")),
        );
        expect(runner.calls).toEqual([]);
        expect(await modeOf(site.data)).toBe(0o777);
      } finally {
        await rm(site.home, { recursive: true, force: true });
      }
    });

    test("an approved privacy repair failure warns with the error and remaining command, not skipped", async () => {
      const site = await siteFor();
      const runner = privacyRunner({
        exitCode: 2,
        stdout: '{"refused":"unreadable"}\n',
        stderr: "",
      });
      const events = eventRecorder();
      try {
        const exit = await runSetup({
          site,
          runner: runner.service,
          eventService: events.service,
          flags: { yes: true, "no-interactive": true },
        });

        if (Exit.isFailure(exit)) throw new Error(`expected setup to finish: ${String(exit.cause)}`);
        expect(await modeOf(site.data)).toBe(0o777);
        expect(runner.calls.length).toBeGreaterThan(0);
        expect(events.warnings.map(({ code }) => code)).toEqual(["LANDO_HOST_CHANGE_FAILED"]);
        const [warning] = events.warnings;
        expect(warning).toMatchObject({
          code: "LANDO_HOST_CHANGE_FAILED",
          context: {
            change: "core:repair-root-privacy",
            reason: expect.stringContaining("refused to change anything (unreadable)"),
          },
        });
        expect(warning?.body).toContain(site.data);
        expect(warning?.remediation).toContain(`chmod go-w '${site.data}'`);
      } finally {
        await rm(site.home, { recursive: true, force: true });
      }
    });

    test("declining the recommended privacy repair keeps the skipped-change warning", async () => {
      const site = await siteFor();
      const runner = privacyRunner();
      const events = eventRecorder();
      try {
        const exit = await runSetup({
          site,
          runner: runner.service,
          eventService: events.service,
          interaction: InteractionService.of({
            ...makeTestInteractionService({
              answers: { "setup-host-changes": "false" },
            }).service,
            isInteractive: Effect.succeed(true),
          }),
          flags: {},
        });

        if (Exit.isFailure(exit)) throw new Error(`expected setup to finish: ${String(exit.cause)}`);
        expect(await modeOf(site.data)).toBe(0o777);
        expect(runner.calls).toEqual([]);
        expect(events.warnings.map(({ code }) => code)).toContain("LANDO_HOST_CHANGE_SKIPPED");
        expect(events.warnings.map(({ code }) => code)).not.toContain("LANDO_HOST_CHANGE_FAILED");
      } finally {
        await rm(site.home, { recursive: true, force: true });
      }
    });

    test("privacy apply without the ownership repair refuses the root-owned target and reports what remains", async () => {
      const site = await rootOwnedSiteFor();
      try {
        const plan = await Effect.runPromise(
          planRootPrivacyRepair({
            paths: site.paths,
            uid,
            env: site.env,
            invocation: ["/usr/local/bin/lando"],
            rootOwnershipRepair: {
              paths: [site.data],
              gid: process.getgid?.() ?? uid,
            },
          }).pipe(Effect.provideService(FileSystem, site.fileSystem)),
        );
        const proposal = plan.proposal;
        if (proposal === undefined) throw new Error("expected a planned privacy repair");
        const applier: HostChangeApplier = {
          approved: (id) => (id === REPAIR_ROOT_PRIVACY ? proposal.change : undefined),
          apply: () =>
            proposal
              .apply({
                run: () =>
                  Effect.succeed({
                    exitCode: 2,
                    stdout: '{"refused":"foreign-owner"}\n',
                    stderr: "",
                  }),
              })
              .pipe(Effect.as({ id: REPAIR_ROOT_PRIVACY, outcome: "stale" as const })),
        };
        const events = eventRecorder();
        await Effect.runPromise(
          applyLandoRootsPrivacy(applier, plan).pipe(
            Effect.provideService(EventService, events.service),
            Effect.provideService(CliInvocation, {
              ...processInvocationDefaults,
              cwd: site.home,
              env: site.env,
            }),
          ),
        );

        expect(events.warnings.map(({ code }) => code)).toEqual(["LANDO_HOST_CHANGE_FAILED"]);
        const [warning] = events.warnings;
        expect(warning).toMatchObject({
          code: "LANDO_HOST_CHANGE_FAILED",
          context: {
            change: "core:repair-root-privacy",
            reason: expect.stringContaining("foreign-owner"),
          },
        });
        expect(warning?.body).toContain(site.data);
        expect(warning?.remediation).toContain(`chmod go-w '${site.data}'`);
      } finally {
        await rm(site.home, { recursive: true, force: true });
      }
    });
  },
);
