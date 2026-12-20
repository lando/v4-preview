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
import { GlobalConfig, ProviderId } from "@lando/sdk/schema";
import { PathsService, ProcessRunner } from "@lando/sdk/services";
import { Effect, Exit, Layer, Schema, Stream } from "effect";
import { setupSpec } from "../../src/cli/command-specs/meta-setup.ts";
import { databaseAdminSeedRootDoctor } from "../../src/cli/commands/doctor-database-admin-seed.ts";
import { webReportStorageDoctor } from "../../src/cli/commands/doctor-web-report-storage.ts";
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

const privacyRunner = () => {
  const calls: Array<ReadonlyArray<string>> = [];
  const service = ProcessRunner.of({
    run: (options) =>
      Effect.sync(() => {
        const argv = [options.cmd, ...options.args];
        calls.push(argv);
        const index = argv.indexOf("__internal:repair-root-privacy");
        if (index === -1) return { exitCode: 127, stdout: "", stderr: "unexpected command" };
        const lines: string[] = [];
        const exitCode = runRootPrivacyCli(argv.slice(index + 1), (line) => lines.push(line));
        return { exitCode, stdout: lines.join(""), stderr: "" };
      }),
    stream: () => Stream.empty,
    streamWithExit: () => Stream.empty,
  });
  return { service, calls };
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
  },
);
