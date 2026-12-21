import { describe, expect, test } from "bun:test";
import { chmod, mkdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runRootPrivacyCli } from "@lando/engine/host/root-privacy-repair";
import { makeLandoPaths } from "@lando/paths";
import { safeTempBase } from "@lando/paths/testing";
import { GlobalConfig } from "@lando/sdk/schema";
import { ConfigService, InteractionService, PathsService, ProcessRunner } from "@lando/sdk/services";
import * as StateStore from "@lando/state-store/service";
import { Effect, Layer, Schema, Stream } from "effect";
import { databaseAdminSeedRootDoctor } from "../../src/cli/commands/doctor-database-admin-seed.ts";
import { HostDnsResolver } from "../../src/cli/commands/doctor-host-dns.ts";
import { collectDoctorReport } from "../../src/cli/commands/doctor-report.ts";
import { doctorSections } from "../../src/cli/commands/doctor-sections.ts";
import { webReportStorageDoctor } from "../../src/cli/commands/doctor-web-report-storage.ts";
import { CliInvocation, processInvocationDefaults } from "../../src/runtime/invocation-context.ts";
import { makeTestInteractionService } from "../../src/testing/interaction.ts";

const ASKS = "Run `lando doctor --fix` or `lando setup` (Lando asks before changing these permissions)";
const temp = safeTempBase();
const uid = process.getuid?.() ?? 1000;

const modeOf = (path: string) => stat(path).then((value) => value.mode & 0o777);

const defaultRoots = async (options: { readonly reportsMode?: number; readonly dataMode?: number } = {}) => {
  const home = await realpath(await temp.mkdtemp("lando-doctor-privacy-"));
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
  await chmod(data, options.dataMode ?? 0o755);
  await chmod(cache, 0o700);
  await chmod(conf, 0o700);
  const reports = join(cache, "web-reports");
  if (options.reportsMode !== undefined) {
    await mkdir(reports, { mode: 0o700 });
    await chmod(reports, options.reportsMode);
  }
  return { home, env, paths, data, cache, conf, reports };
};

const invocation = ["/usr/local/bin/lando"];
const redact = (value: string) => value;

describe.skipIf(process.platform === "win32" || uid === 0 || temp.skipReason !== undefined)(
  "doctor root privacy eligibility",
  () => {
    test("a default data root refusal names the automatic repair before the manual chmod", async () => {
      const site = await defaultRoots({ dataMode: 0o777 });
      try {
        const result = await Effect.runPromise(
          databaseAdminSeedRootDoctor(redact, {
            env: site.env,
            platform: "linux",
            invocation,
          }).pipe(Effect.provideService(PathsService, site.paths)),
        );

        expect(result.checks[0]).toMatchObject({
          name: "database-admin-seed-root",
          status: "warn",
          recovery: "automatic",
          context: { reason: "world-writable", path: site.data, mode: "0777" },
        });
        const description = result.checks[0]?.solutions[0]?.description ?? "";
        expect(description).toContain(ASKS);
        expect(description.indexOf(ASKS)).toBeLessThan(description.indexOf("chmod o-w"));
      } finally {
        await rm(site.home, { recursive: true, force: true });
      }
    });

    test("overridden data roots stay manual advice", async () => {
      const site = await defaultRoots({ dataMode: 0o777 });
      try {
        const override = join(site.home, "custom-data");
        await mkdir(override, { mode: 0o700 });
        await chmod(override, 0o777);
        const overridden = makeLandoPaths({
          env: site.env,
          platform: "linux",
          sources: { user: false, env: false },
          userDataRoot: override,
        });
        const result = await Effect.runPromise(
          databaseAdminSeedRootDoctor(redact, {
            env: site.env,
            platform: "linux",
            invocation,
          }).pipe(Effect.provideService(PathsService, overridden)),
        );

        expect(result.checks[0]).toMatchObject({
          status: "warn",
          recovery: "manual",
          context: { path: override },
        });
        expect(result.checks[0]?.solutions[0]?.description).not.toContain(ASKS);
      } finally {
        await rm(site.home, { recursive: true, force: true });
      }
    });

    test("web-reports not at 0700 at its default cache root offers the automatic repair", async () => {
      const site = await defaultRoots({ reportsMode: 0o755 });
      try {
        const result = await Effect.runPromise(
          webReportStorageDoctor(redact, {
            env: site.env,
            platform: "linux",
            invocation,
          }).pipe(Effect.provideService(PathsService, site.paths)),
        );

        expect(result.checks[0]).toMatchObject({
          name: "web-report-storage",
          status: "warn",
          recovery: "automatic",
          context: { reason: "insecure-mode", path: site.reports, mode: "0755" },
        });
        const description = result.checks[0]?.solutions[0]?.description ?? "";
        expect(description).toContain(ASKS);
        expect(description.indexOf(ASKS)).toBeLessThan(description.indexOf("chmod 700"));
      } finally {
        await rm(site.home, { recursive: true, force: true });
      }
    });
  },
);

const interactionService = (interactive: boolean) =>
  InteractionService.of({
    ...makeTestInteractionService({ answers: { "doctor-host-changes": "y" } }).service,
    isInteractive: Effect.succeed(interactive),
  });

const internalRunner = () => {
  const calls: Array<{ readonly argv: readonly string[] }> = [];
  const service = ProcessRunner.of({
    run: (options) =>
      Effect.sync(() => {
        const argv = [options.cmd, ...options.args];
        calls.push({ argv });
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

const commandNotes = (
  options: { readonly fix: boolean; readonly interactive: boolean },
  site: Awaited<ReturnType<typeof defaultRoots>>,
) => {
  const runner = internalRunner();
  const interaction = interactionService(options.interactive);
  const config = Schema.decodeUnknownSync(GlobalConfig)({ telemetry: { enabled: false } });
  const configService = ConfigService.of({
    load: Effect.succeed(config),
    get: (key) => Effect.succeed(config[key]),
  });
  const invocationContext = {
    ...processInvocationDefaults,
    cwd: site.home,
    env: site.env,
  };
  return Effect.gen(function* () {
    const support = yield* Layer.build(
      Layer.mergeAll(
        Layer.succeed(PathsService, site.paths),
        Layer.succeed(ConfigService, configService),
        Layer.succeed(InteractionService, interaction),
        Layer.succeed(ProcessRunner, runner.service),
        Layer.succeed(CliInvocation, invocationContext),
        StateStore.layer,
        HostDnsResolver.layer,
      ),
    );
    const doctorOptions = { fix: options.fix, sections: ["lando-roots"] };
    const table = doctorSections({
      options: doctorOptions,
      sourceEnv: site.env,
      budgetMs: 10_000,
      redact,
    }).filter(({ id }) => id === "lando-roots");
    const report = yield* collectDoctorReport({
      options: { ...doctorOptions, env: site.env },
      contexts: { config: support },
      table,
    });
    return { report, calls: runner.calls };
  }).pipe(Effect.scoped);
};

describe.skipIf(process.platform === "win32" || uid === 0 || temp.skipReason !== undefined)(
  "doctor --section lando-roots --fix",
  () => {
    test("interactive fix asks, applies through ProcessRunner without provider bootstrap, and reports recovered", async () => {
      const site = await defaultRoots({ dataMode: 0o777, reportsMode: 0o755 });
      try {
        const { report, calls } = await Effect.runPromise(
          commandNotes({ fix: true, interactive: true }, site),
        );

        expect(calls.map(({ argv }) => argv)).toEqual([
          expect.arrayContaining(["__internal:repair-root-privacy", "--uid", String(uid)]),
          expect.arrayContaining(["__internal:repair-root-privacy", "--uid", String(uid)]),
        ]);
        expect(await modeOf(site.data)).toBe(0o755);
        expect(await modeOf(site.reports)).toBe(0o700);
        const seed = report.checks.find(({ name }) => name === "database-admin-seed-root");
        const web = report.checks.find(({ name }) => name === "web-report-storage");
        expect(seed).toMatchObject({ status: "pass", context: { fixOutcome: "recovered" } });
        expect(web).toMatchObject({ status: "pass", context: { fixOutcome: "recovered" } });
      } finally {
        await rm(site.home, { recursive: true, force: true });
      }
    });

    test("cannot ask: changes nothing and reports skipped-manual pointing at lando setup --yes", async () => {
      const site = await defaultRoots({ dataMode: 0o777, reportsMode: 0o755 });
      try {
        const { report, calls } = await Effect.runPromise(
          commandNotes({ fix: true, interactive: false }, site),
        );

        expect(calls).toEqual([]);
        expect(await modeOf(site.data)).toBe(0o777);
        expect(await modeOf(site.reports)).toBe(0o755);
        const seed = report.checks.find(({ name }) => name === "database-admin-seed-root");
        const web = report.checks.find(({ name }) => name === "web-report-storage");
        expect(seed).toMatchObject({ status: "warn", context: { fixOutcome: "skipped-manual" } });
        expect(web).toMatchObject({ status: "warn", context: { fixOutcome: "skipped-manual" } });
        expect(seed?.solutions[0]?.description).toContain("lando setup --yes");
        expect(web?.solutions[0]?.description).toContain("lando setup --yes");
      } finally {
        await rm(site.home, { recursive: true, force: true });
      }
    });
  },
);
