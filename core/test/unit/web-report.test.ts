import { test as bunTest, expect } from "bun:test";
import { chmod, link, lstat, mkdir, readFile, readdir, rename, symlink, utimes } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeLandoPaths } from "@lando/paths";
import { writeAccessVerdict } from "@lando/paths/private-write";
import { PathsService } from "@lando/sdk/services";
import { PrivateFileAccessError, PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { WebReportError, createWebReport } from "../../src/cli/web-report.ts";
import { webReportRemedy } from "../../src/cli/web-report-storage.ts";
import { withProcess } from "../_support/process-runner.ts";

const test = bunTest.skipIf(webReportTempSkipReason !== undefined);

import { aged, webReportFixture as fixture, webReportTempSkipReason } from "../_support/web-report.ts";

test("each invocation owns a separate private HTML file under the user cache", async () => {
  await using site = await fixture();
  const first = await site.run(createWebReport("one"));
  const second = await site.run(createWebReport("two"));
  const directory = dirname(first.path);
  expect(dirname(directory)).toBe(site.cache);
  expect(first.path).toEndWith(".html");
  expect(first.path).not.toBe(second.path);
  expect(await readFile(first.path, "utf8")).toStartWith("one");
  expect(await readFile(second.path, "utf8")).toStartWith("two");
  if (process.platform !== "win32") {
    expect((await lstat(directory)).mode & 0o777).toBe(0o700);
    expect((await lstat(first.path)).mode & 0o777).toBe(0o600);
  } else {
    const access = await site.run(PrivateFileAccessService);
    await access.verify(directory, "directory");
    await access.verify(first.path);
  }
});

test("replacement publishes a new inode at the same private browser URL", async () => {
  await using site = await fixture();
  const report = await site.run(createWebReport("pending"));
  const before = await lstat(report.path, { bigint: true });
  await site.run(report.replace("completed ✓"));
  const after = await lstat(report.path, { bigint: true });
  expect(after.ino).not.toBe(before.ino);
  if (process.platform !== "win32") expect(after.mode & 0o777n).toBe(0o600n);
  const opened: string[] = [];
  await site.run(
    report.open.pipe(
      withProcess(async ({ cmd }) => {
        opened.push(await readFile(fileURLToPath(cmd.at(-1) ?? ""), "utf8"));
        return { exitCode: 0 };
      }),
    ),
  );
  expect(opened).toHaveLength(1);
  expect(opened[0]).toStartWith("completed ✓");
  expect(await readdir(dirname(report.path))).toEqual([basename(report.path)]);
});

test("a failed host opener leaves a readable report and returns a typed failure", async () => {
  await using site = await fixture();
  const report = await site.run(createWebReport("ready"));
  const error = await site.run(
    report.open.pipe(
      withProcess(async () => ({ exitCode: 1 })),
      Effect.flip,
    ),
  );
  expect(error).toBeInstanceOf(WebReportError);
  expect(await readFile(report.path, "utf8")).toStartWith("ready");
});

for (const denied of ["directory", "file"] as const) {
  test(`a denied ${denied} ACL stops publication before any report bytes are written`, async () => {
    await using site = await fixture();
    const contents: string[] = [];
    const error = await site.run(
      createWebReport("sensitive").pipe(
        Effect.provideService(PrivateFileAccessService, {
          enforce: async (path, kind) => {
            if ((kind ?? "file") !== denied) return;
            if (kind === "directory") contents.push(...(await readdir(path)));
            else contents.push(await readFile(path, "utf8"));
            throw new PrivateFileAccessError(path);
          },
          verify: async () => undefined,
        }),
        Effect.flip,
      ),
    );
    expect(error).toBeInstanceOf(WebReportError);
    expect(contents).toEqual(denied === "directory" ? [] : [""]);
    expect(await readdir(join(site.cache, "web-reports"))).toEqual([]);
  });
}

test("a redirected report directory cannot be used for expiry or replacement", async () => {
  await using site = await fixture();
  const report = await site.run(createWebReport("original"));
  const directory = dirname(report.path);
  const moved = join(site.root, "moved");
  await utimes(report.path, 1, 1);
  await rename(directory, moved);
  await symlink(moved, directory, process.platform === "win32" ? "junction" : "dir");
  const error = await site.run(Effect.flip(createWebReport("fresh")));
  expect(error).toBeInstanceOf(WebReportError);
  expect(error.refusal).toMatchObject({ reason: "symlink", path: directory });
  expect(error.refusal?.mode).toBeUndefined();
  expect(await site.run(Effect.flip(report.replace("new")))).toMatchObject({
    refusal: { reason: "symlink", path: directory },
  });
  expect(await readdir(moved)).toEqual([basename(report.path)]);
  expect(await readFile(report.path, "utf8")).toStartWith("original");
});

test.skipIf(process.platform === "win32")(
  "a moved cache with a symlink at its old path cannot replace or open",
  async () => {
    await using site = await fixture();
    const report = await site.run(createWebReport("original"));
    const directory = dirname(report.path);
    const moved = join(site.root, "moved-cache");
    await rename(site.cache, moved);
    await symlink(moved, site.cache, "dir");

    const replacement = await site.run(Effect.flip(report.replace("replacement")));
    expect(replacement).toBeInstanceOf(WebReportError);
    expect(replacement.refusal).toMatchObject({ reason: "redirected", path: directory });

    const launches: string[] = [];
    const opened = await site.run(
      report.open.pipe(
        withProcess(async ({ cmd }) => {
          launches.push(cmd[0] ?? "");
          return { exitCode: 0 };
        }),
        Effect.flip,
      ),
    );
    expect(opened).toBeInstanceOf(WebReportError);
    expect(opened).toMatchObject({ refusal: { reason: "redirected", path: directory } });
    expect(launches).toEqual([]);
    expect(await readFile(join(moved, "web-reports", basename(report.path)), "utf8")).toStartWith("original");
  },
);

test.skipIf(process.platform === "win32")("a shared directory is neither adopted nor chmodded", async () => {
  await using site = await fixture();
  const report = await site.run(createWebReport("original"));
  const directory = dirname(report.path);
  await chmod(directory, 0o755);
  const error = await site.run(Effect.flip(createWebReport("fresh")));
  expect(error).toBeInstanceOf(WebReportError);
  expect(error.refusal).toEqual({ reason: "insecure-mode", path: directory, mode: "0755" });
  expect(error.message).toContain(directory);
  expect(error.remediation).toContain("chmod 700");
  expect(error.remediation).toContain(directory);
  expect((await lstat(directory)).mode & 0o777).toBe(0o755);
});

for (const kind of ["symlink", "hardlink"] as const) {
  test.skipIf(process.platform === "win32")(`expiry, opening and replacement reject a ${kind}`, async () => {
    await using site = await fixture();
    const report = await site.run(createWebReport("original"));
    const outside = join(site.root, "outside");
    await rename(report.path, outside);
    await utimes(outside, 1, 1);
    if (kind === "symlink") await symlink(outside, report.path);
    else await link(outside, report.path);
    await site.run(createWebReport("next"));
    expect(await site.run(Effect.flip(report.replace("replacement")))).toBeInstanceOf(WebReportError);
    const launches: string[] = [];
    const error = await site.run(
      report.open.pipe(
        withProcess(async ({ cmd }) => {
          launches.push(cmd[0] ?? "");
          return { exitCode: 0 };
        }),
        Effect.flip,
      ),
    );
    expect(error).toBeInstanceOf(WebReportError);
    expect(launches).toEqual([]);
    expect(await readFile(report.path, "utf8")).toStartWith("original");
    expect((await lstat(report.path)).isSymbolicLink()).toBe(kind === "symlink");
  });
}

const cachedAt = (site: Awaited<ReturnType<typeof fixture>>, cache: string) =>
  Effect.provideService(
    PathsService,
    makeLandoPaths({ userCacheRoot: cache, userConfRoot: join(site.root, "conf") }),
  );

test.skipIf(process.platform === "win32")(
  "a cache under a directory other users can write is refused without changing its mode",
  async () => {
    await using site = await fixture();
    const shared = join(site.root, "shared");
    await mkdir(shared, { mode: 0o700 });
    await chmod(shared, 0o777);
    const refused = await site.run(
      createWebReport("sensitive").pipe(cachedAt(site, join(shared, "cache")), Effect.flip),
    );
    expect(refused).toBeInstanceOf(WebReportError);
    expect(refused.refusal).toEqual({ reason: "world-writable", path: shared, mode: "0777" });
    expect(refused.message).toContain(shared);
    expect(refused.remediation).toContain(`chmod o-w '${shared}'`);
    expect((await lstat(shared)).mode & 0o7777).toBe(0o777);
    expect(await readdir(shared)).toEqual([]);
    await chmod(shared, 0o1777);
    const report = await site.run(createWebReport("sensitive").pipe(cachedAt(site, join(shared, "sticky"))));
    expect(await readFile(report.path, "utf8")).toStartWith("sensitive");
    expect((await lstat(shared)).mode & 0o7777).toBe(0o1777);
  },
);

const privateGroup =
  process.platform !== "win32" &&
  process.getuid !== undefined &&
  process.getgid !== undefined &&
  writeAccessVerdict(0o775, [process.getuid()], process.getgid()).private;

test.skipIf(!privateGroup)(
  "a cache under a directory writable only through the user's private group is accepted",
  async () => {
    await using site = await fixture();
    const parent = join(site.root, "projects");
    const cache = join(parent, "cache");
    await mkdir(cache, { recursive: true, mode: 0o700 });
    await chmod(parent, 0o775);
    await chmod(cache, 0o775);
    const report = await site.run(createWebReport("sensitive").pipe(cachedAt(site, cache)));
    expect(await readFile(report.path, "utf8")).toStartWith("sensitive");
    expect((await lstat(parent)).mode & 0o777).toBe(0o775);
    expect((await lstat(cache)).mode & 0o777).toBe(0o775);
    expect((await lstat(dirname(report.path))).mode & 0o777).toBe(0o700);
  },
);

test.skipIf(process.platform === "win32")(
  "a replaced report directory is refused as redirected",
  async () => {
    await using site = await fixture();
    const report = await site.run(createWebReport("original"));
    const directory = dirname(report.path);
    await rename(directory, join(site.root, "moved"));
    await mkdir(directory, { mode: 0o700 });
    const error = await site.run(Effect.flip(report.replace("replacement")));
    expect(error).toBeInstanceOf(WebReportError);
    expect(error.refusal).toMatchObject({ reason: "redirected", path: directory, mode: "0700" });
    expect(error.remediation).toContain(directory);
    expect(await readFile(join(site.root, "moved", basename(report.path)), "utf8")).toStartWith("original");
  },
);

test.skipIf(process.platform === "win32")(
  "a report whose ancestor becomes writable by others is not opened, replaced or expired",
  async () => {
    await using site = await fixture();
    const report = await site.run(createWebReport("original"));
    await utimes(report.path, 1, 1);
    await chmod(site.root, 0o777);
    const launches: string[] = [];
    const errors = [
      await site.run(Effect.flip(report.replace("replacement"))),
      await site.run(
        report.open.pipe(
          withProcess(async ({ cmd }) => {
            launches.push(cmd[0] ?? "");
            return { exitCode: 0 };
          }),
          Effect.flip,
        ),
      ),
      await site.run(Effect.flip(aged(createWebReport("next")))),
    ];
    for (const error of errors) {
      expect(error).toBeInstanceOf(WebReportError);
      expect(error).toMatchObject({ refusal: { reason: "world-writable", path: site.root, mode: "0777" } });
    }
    expect(launches).toEqual([]);
    expect(await readdir(dirname(report.path))).toEqual([basename(report.path)]);
    expect(await readFile(report.path, "utf8")).toStartWith("original");
    await chmod(site.root, 0o700);
  },
);

test.skipIf(process.platform === "win32")(
  "a symlinked cache root stores the report through its trusted target under the configured spelling",
  async () => {
    await using site = await fixture();
    const target = join(site.root, "target");
    await mkdir(target, { mode: 0o700 });
    const link = join(site.root, "cache-link");
    await symlink(target, link, "dir");

    const report = await site.run(createWebReport("through link").pipe(cachedAt(site, link)));
    expect(report.path).toStartWith(`${link}/web-reports/`);
    expect(await readFile(report.path, "utf8")).toStartWith("through link");
    expect((await lstat(join(target, "web-reports"))).mode & 0o777).toBe(0o700);
    await site.run(report.replace("through link replaced"));
    expect(await readFile(join(target, "web-reports", basename(report.path)), "utf8")).toStartWith(
      "through link replaced",
    );
    expect(await readFile(report.path, "utf8")).toStartWith("through link replaced");
  },
);

test.skipIf(process.platform === "win32")(
  "a configured symlink and .. cache spelling stores under the kernel path and rechecks that spelling",
  async () => {
    await using site = await fixture();
    const elsewhere = join(site.root, "elsewhere");
    await mkdir(join(elsewhere, "x"), { recursive: true, mode: 0o700 });
    for (const dir of [elsewhere, join(elsewhere, "x")]) await chmod(dir, 0o700);
    await symlink(join(elsewhere, "x"), join(site.root, "link"), "dir");
    const cache = `${site.root}/link/../cache`;

    const report = await site.run(createWebReport("kernel spelling").pipe(cachedAt(site, cache)));
    expect(report.path).toStartWith(`${cache}/web-reports/`);
    expect(await readFile(report.path, "utf8")).toStartWith("kernel spelling");
    const physical = join(elsewhere, "cache", "web-reports");
    expect((await lstat(physical)).mode & 0o777).toBe(0o700);
    expect(await readdir(physical)).toEqual([basename(report.path)]);
    await site.run(report.replace("kernel spelling replaced"));
    expect(await readFile(join(physical, basename(report.path)), "utf8")).toStartWith(
      "kernel spelling replaced",
    );
  },
);

test("an insecure-mode remedy gives a runnable chmod only for a path it can quote", () => {
  expect(webReportRemedy({ reason: "insecure-mode", path: "/cache/web reports" })).toBe(
    "Make '/cache/web reports' an owner-only directory with `chmod 700 '/cache/web reports'`.",
  );
  const unquotable = webReportRemedy({ reason: "insecure-mode", path: "/cache/web\nreports" });
  expect(unquotable).not.toContain("chmod");
  expect(unquotable).toContain("0700");
});
