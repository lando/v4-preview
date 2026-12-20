import { expect, test } from "bun:test";
import { chmod, link, lstat, mkdir, readFile, readdir, rename, symlink, utimes } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeAccessIsPrivate } from "@lando/engine/host/private-group";
import { makeLandoPaths } from "@lando/paths";
import { PathsService } from "@lando/sdk/services";
import { PrivateFileAccessError, PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { WebReportError, createWebReport } from "../../src/cli/web-report.ts";
import { withProcess } from "../_support/process-runner.ts";
import { aged, webReportFixture as fixture } from "../_support/web-report.ts";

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
  expect(await site.run(Effect.flip(createWebReport("fresh")))).toBeInstanceOf(WebReportError);
  expect(await site.run(Effect.flip(report.replace("new")))).toBeInstanceOf(WebReportError);
  expect(await readdir(moved)).toEqual([basename(report.path)]);
  expect(await readFile(report.path, "utf8")).toStartWith("original");
});

test.skipIf(process.platform === "win32")("a shared directory is neither adopted nor chmodded", async () => {
  await using site = await fixture();
  const report = await site.run(createWebReport("original"));
  const directory = dirname(report.path);
  await chmod(directory, 0o755);
  expect(await site.run(Effect.flip(createWebReport("fresh")))).toBeInstanceOf(WebReportError);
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
  writeAccessIsPrivate(0o775, process.getuid(), process.getgid());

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
    for (const error of errors) expect(error).toBeInstanceOf(WebReportError);
    expect(launches).toEqual([]);
    expect(await readdir(dirname(report.path))).toEqual([basename(report.path)]);
    expect(await readFile(report.path, "utf8")).toStartWith("original");
    await chmod(site.root, 0o700);
  },
);
