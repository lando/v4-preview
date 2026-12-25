import { test as bunTest, expect } from "bun:test";
import { ok } from "node:assert/strict";
import { chmod, mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { renderAppStatusPage } from "@lando/container-runtime/http-status-page";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { type BufferedRendererIO, createBufferedRendererIO } from "@lando/renderer/io";
import { layerPlainService } from "@lando/renderer/runtime";
import type { StartAppResult } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { PrivateFileAccessError, PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Cause, Effect, Exit } from "effect";
import { reportInfo, reportStart, webReportPrivacyAdvice } from "../../src/cli/web-reporting";
import { CliInvocation } from "../../src/runtime/invocation-context";
import { withProcess } from "../_support/process-runner";
import { webReportFixture, webReportTempSkipReason } from "../_support/web-report";
import { result as infoResult } from "../cli/info-storage-fixtures";

const test = bunTest.skipIf(webReportTempSkipReason !== undefined);

const reportPath = async (cache: string) => {
  const directory = join(cache, "web-reports");
  const entries = await readdir(directory);
  expect(entries).toHaveLength(1);
  const [name] = entries;
  ok(name);
  return join(directory, name);
};

const tabTitle = (html: string) => {
  const title = /<title>([^<]+)<\/title>/u.exec(html)?.[1];
  ok(title);
  return title;
};

const runReport = <A, E, R>(
  operation: Effect.Effect<A, E, R>,
  cwd: string,
  options: {
    readonly io?: BufferedRendererIO;
    readonly env?: Readonly<Record<string, string | undefined>>;
  } = {},
) => {
  const io = options.io ?? createBufferedRendererIO({ isTTY: false, stdoutIsTTY: false });
  return Effect.gen(function* () {
    const access = yield* PrivateFileAccessService;
    let closed = false;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        closed = true;
      }),
    );
    const scopedAccess = PrivateFileAccessService.of({
      enforce: async (path, kind) => {
        if (closed) throw new PrivateFileAccessError(path);
        await access.enforce(path, kind);
      },
      verify: async (path, kind) => {
        if (closed) throw new PrivateFileAccessError(path);
        await access.verify(path, kind);
      },
    });
    return yield* operation.pipe(
      Effect.provideService(PrivateFileAccessService, scopedAccess),
      Effect.provideService(CliInvocation, {
        cwd,
        env: options.env ?? {},
        io,
        setExitCode: () => undefined,
      }),
      Effect.provideService(RedactionService, makeRedactionService()),
      Effect.provide(layerPlainService(io)),
      withProcess(async () => ({ exitCode: 1 })),
    );
  }).pipe(Effect.scoped);
};

const runStart = <E>(
  operation: Effect.Effect<StartAppResult, E>,
  cwd: string,
  options: Parameters<typeof runReport>[2] = {},
) => {
  const { operation: reported, finish } = reportStart(operation, false);
  return { operation: runReport(reported, cwd, options), finish };
};

test("a successful start settles after command teardown and withholds the snapshot on late failure", async () => {
  const result = { app: "settlement-sentinel", servicesStarted: [] } satisfies StartAppResult;
  for (const exitCode of [0, 1]) {
    await using site = await webReportFixture();
    const start = runStart(Effect.succeed(result), site.root);

    expect(await site.run(start.operation)).toBe(result);
    const path = await reportPath(site.cache);
    const pending = await readFile(path, "utf8");
    expect(pending).toMatch(/<script\b/u);
    expect(pending).not.toContain(result.app);

    await start.finish(exitCode);
    const settled = await readFile(path, "utf8");
    expect(settled).not.toMatch(/<script\b/u);
    if (exitCode === 0) {
      expect(settled).toContain(result.app);
    } else {
      expect(settled).not.toContain(result.app);
      expect(tabTitle(settled)).toBe(tabTitle(renderAppStatusPage({ kind: "unavailable" })));
    }
  }
});

test("a refused report warning names the directory and remedy, redacted, and keeps the operation result", async () => {
  await using site = await webReportFixture();
  const secret = "web'report-secret-1234";
  const shared = join(site.root, `${secret}-shared`);
  await mkdir(shared, { mode: 0o700 });
  await chmod(shared, 0o777);
  const cache = join(shared, "cache");
  const paths = makeLandoPaths({ userCacheRoot: cache, userConfRoot: join(site.root, "conf") });
  const io = createBufferedRendererIO({ isTTY: false, stdoutIsTTY: false });
  const result = { ...infoResult(), app: "refused-report" };
  const info = reportInfo(Effect.succeed({ result, exited: new Set<string>() }), false);

  const observed = await site.run(
    runReport(info.operation.pipe(Effect.provideService(PathsService, paths)), site.root, {
      io,
      env: { API_TOKEN: secret },
    }),
  );

  expect(observed).toBe(result);
  const warning = io.stderr();
  expect(warning).toContain("Could not safely store the private web report");
  expect(warning).toContain("chmod o-w");
  expect(warning).toContain("[redacted]-shared");
  expect(warning).not.toContain(secret);
  expect(warning).not.toContain("report-secret-1234");
});

test("a refused report at the default cache root or web-reports appends the doctor fix sentence", async () => {
  const ADVICE = "Or run `lando doctor --section lando-roots --fix`.";
  for (const layout of ["cache", "reports"] as const) {
    await using site = await webReportFixture();
    const env = { HOME: site.root };
    const paths = makeLandoPaths({
      env,
      platform: "linux",
      sources: { user: false, env: false },
    });
    const cacheRoot = paths.roots.userCacheRoot;
    const io = createBufferedRendererIO({ isTTY: false, stdoutIsTTY: false });
    const result = { ...infoResult(), app: `privacy-${layout}` };
    if (layout === "cache") {
      await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
      await chmod(cacheRoot, 0o777);
    } else {
      await mkdir(join(cacheRoot, "web-reports"), { recursive: true, mode: 0o700 });
      await chmod(cacheRoot, 0o700);
      await chmod(join(cacheRoot, "web-reports"), 0o755);
    }
    const info = reportInfo(Effect.succeed({ result, exited: new Set<string>() }), false);

    expect(
      await site.run(
        runReport(info.operation.pipe(Effect.provideService(PathsService, paths)), site.root, {
          io,
          env,
        }),
      ),
    ).toBe(result);

    const warning = io.stderr();
    expect(warning).toContain(layout === "cache" ? "chmod o-w" : "chmod 700");
    expect(warning).toContain(ADVICE);
  }
});

test("an overridden world-writable cache root gets the manual remedy without the doctor fix sentence", async () => {
  const ADVICE = "Or run `lando doctor --section lando-roots --fix`.";
  await using site = await webReportFixture();
  await mkdir(site.cache, { mode: 0o700 });
  await chmod(site.cache, 0o777);
  const io = createBufferedRendererIO({ isTTY: false, stdoutIsTTY: false });
  const result = { ...infoResult(), app: "privacy-override" };
  const info = reportInfo(Effect.succeed({ result, exited: new Set<string>() }), false);

  expect(await site.run(runReport(info.operation, site.root, { io, env: { HOME: site.root } }))).toBe(result);

  const warning = io.stderr();
  expect(warning).toContain("chmod o-w");
  expect(warning).not.toContain(ADVICE);
});

test("web-report repair advice requires the default cache root and a fixable reason", () => {
  const cache = "/home/dev/.cache/lando";
  const context = { cacheRoot: cache, defaultCacheRoot: cache, platform: "linux" };
  const reports = join(cache, "web-reports");

  expect(webReportPrivacyAdvice({ reason: "world-writable", path: cache }, context)).toContain(
    "lando doctor --section lando-roots --fix",
  );
  expect(webReportPrivacyAdvice({ reason: "shared-group-writable", path: cache }, context)).toContain(
    "lando doctor --section lando-roots --fix",
  );
  expect(webReportPrivacyAdvice({ reason: "group-unproven", path: cache }, context)).toContain(
    "lando doctor --section lando-roots --fix",
  );
  expect(webReportPrivacyAdvice({ reason: "insecure-mode", path: reports }, context)).toContain(
    "lando doctor --section lando-roots --fix",
  );
  for (const refusal of [
    { reason: "foreign-owner", path: cache },
    { reason: "symlink", path: cache },
    { reason: "not-directory", path: cache },
    { reason: "foreign-owner", path: reports },
  ] as const)
    expect(webReportPrivacyAdvice(refusal, context)).toBe("");
  expect(
    webReportPrivacyAdvice(
      { reason: "world-writable", path: "/custom/cache" },
      { cacheRoot: "/custom/cache", defaultCacheRoot: cache, platform: "linux" },
    ),
  ).toBe("");
});

test("a failed report update warns without the path after runtime teardown", async () => {
  await using site = await webReportFixture();
  const io = createBufferedRendererIO({ isTTY: false, stdoutIsTTY: false });
  const result = { ...infoResult(), app: "update-refusal-sentinel" };
  const info = reportInfo(Effect.succeed({ result, exited: new Set<string>() }), false);

  expect(await site.run(runReport(info.operation, site.root, { io }))).toBe(result);
  const directory = join(site.cache, "web-reports");
  await chmod(directory, 0o755);
  const before = io.stderr();

  await info.finish(0);

  const warning = io.stderr().slice(before.length);
  expect(warning).toContain("Could not update the web report");
  expect(warning).toContain("(insecure-mode)");
  expect(warning).toContain("lando doctor --section lando-roots");
  expect(warning).not.toContain(directory);
  expect(warning).not.toContain("chmod 700");
});

test("info withdraws its snapshot after command teardown when the command fails late", async () => {
  await using site = await webReportFixture();
  const result = { ...infoResult(), app: "info-settlement-sentinel" };
  const info = reportInfo(Effect.succeed({ result, exited: new Set<string>() }), false);

  expect(await site.run(runReport(info.operation, site.root))).toBe(result);
  const path = await reportPath(site.cache);
  expect(await readFile(path, "utf8")).toContain(result.app);

  await info.finish(1);
  const settled = await readFile(path, "utf8");
  expect(tabTitle(settled)).toBe(tabTitle(renderAppStatusPage({ kind: "unavailable" })));
  expect(settled).not.toContain(result.app);
});

const settleFailedStart = async <E>(operation: Effect.Effect<never, E>, exitCode: number) => {
  await using site = await webReportFixture();
  const start = runStart(operation, site.root);
  const exit = await site.run(Effect.exit(start.operation));
  await start.finish(exitCode);
  const html = await readFile(await reportPath(site.cache), "utf8");
  expect(html).not.toMatch(/<script\b/u);
  return { exit, title: tabTitle(html) };
};

test("an interrupted start settles differently from a failed start without changing the operation exit", async () => {
  const failure = new Error("test start failure");
  const interrupted = await settleFailedStart(Effect.interrupt, 130);
  const failed = await settleFailedStart(Effect.fail(failure), 1);

  ok(Exit.isFailure(interrupted.exit));
  expect(Cause.hasInterruptsOnly(interrupted.exit.cause)).toBe(true);
  expect(failed.exit).toEqual(Exit.fail(failure));
  expect(interrupted.title).toBe(tabTitle(renderAppStatusPage({ kind: "interrupted" })));
  expect(failed.title).toBe(tabTitle(renderAppStatusPage({ kind: "failed" })));
  expect(interrupted.title).not.toBe(failed.title);
});
