import { expect, test } from "bun:test";
import { ok } from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { renderAppStatusPage } from "@lando/container-runtime/http-status-page";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { layerPlainService } from "@lando/renderer/runtime";
import type { StartAppResult } from "@lando/sdk/schema";
import { PrivateFileAccessError, PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Cause, Effect, Exit } from "effect";
import { reportInfo, reportStart } from "../../src/cli/web-reporting";
import { CliInvocation } from "../../src/runtime/invocation-context";
import { withProcess } from "../_support/process-runner";
import { webReportFixture } from "../_support/web-report";
import { result as infoResult } from "../cli/info-storage-fixtures";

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

const runReport = <A, E, R>(operation: Effect.Effect<A, E, R>, cwd: string) => {
  const io = createBufferedRendererIO({ isTTY: false, stdoutIsTTY: false });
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
      Effect.provideService(CliInvocation, { cwd, env: {}, io, setExitCode: () => undefined }),
      Effect.provideService(RedactionService, makeRedactionService()),
      Effect.provide(layerPlainService(io)),
      withProcess(async () => ({ exitCode: 1 })),
    );
  }).pipe(Effect.scoped);
};

const runStart = <E>(operation: Effect.Effect<StartAppResult, E>, cwd: string) => {
  const { operation: reported, finish } = reportStart(operation, false);
  return { operation: runReport(reported, cwd), finish };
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
