import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, realpath, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import type { PrivateGroupHost } from "@lando/paths/private-group";
import { safeTempBase } from "@lando/paths/testing";
import { PathsService } from "@lando/sdk/services";
import { Effect } from "effect";
import {
  type WebReportStorageDoctorOptions,
  webReportStorageDoctor,
} from "../../src/cli/commands/doctor-web-report-storage.ts";

const temp = safeTempBase();
const uid = process.getuid?.() ?? 1000;
const gid = process.getgid?.() ?? 1000;
const passwd = `root:x:0:0:root:/root:/bin/bash\nuser:x:${uid}:${gid}:User:/home/user:/bin/bash\n`;
const privateGroup = `root:x:0:\nuser:x:${gid}:`;
const sharedGroup = `root:x:0:\nusers:x:${gid}:alice`;

const localHost = (groupText = privateGroup): PrivateGroupHost => ({
  exists: () => false,
  run: () => undefined,
  readPasswd: () => passwd,
  readGroup: () => groupText,
});

const redacted = (root: string) => (value: string) => value.replaceAll(root, "<redacted>");

const checksFor = async (root: string, cache: string, options: WebReportStorageDoctorOptions = {}) =>
  Effect.runPromise(
    webReportStorageDoctor(redacted(root), options).pipe(
      Effect.provideService(
        PathsService,
        makeLandoPaths({ userCacheRoot: cache, userConfRoot: join(root, "conf") }),
      ),
    ),
  ).then(({ checks }) => checks);

const withRoot = async (body: (root: string) => Promise<void>) => {
  const root = await realpath(await temp.mkdtemp("lando-web-report-doctor-"));
  try {
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

describe.skipIf(process.platform === "win32" || uid === 0 || temp.skipReason !== undefined)(
  "web-report-storage doctor check",
  () => {
    test("passes for a missing cache root without creating anything", async () => {
      await withRoot(async (root) => {
        const cache = join(root, "missing", "cache");
        const checks = await checksFor(root, cache, { host: localHost() });

        expect(checks).toEqual([
          expect.objectContaining({
            name: "web-report-storage",
            status: "pass",
            context: { path: "<redacted>/missing/cache/web-reports" },
          }),
        ]);
        expect(existsSync(join(root, "missing"))).toBe(false);
      });
    });

    test("accepts a 0775 ancestor and cache root writable only through the user's private group", async () => {
      await withRoot(async (root) => {
        const parent = join(root, "projects");
        const cache = join(parent, "cache");
        await mkdir(cache, { recursive: true, mode: 0o700 });
        await chmod(parent, 0o775);
        await chmod(cache, 0o775);

        const checks = await checksFor(root, cache, { host: localHost() });

        expect(checks).toEqual([
          expect.objectContaining({
            name: "web-report-storage",
            status: "pass",
            context: { path: "<redacted>/projects/cache/web-reports" },
          }),
        ]);
        expect(existsSync(join(cache, "web-reports"))).toBe(false);
      });
    });

    test("warns on a shared-group-writable ancestor with its redacted path, mode, and fix", async () => {
      await withRoot(async (root) => {
        const parent = join(root, "projects");
        await mkdir(parent, { mode: 0o700 });
        await chmod(parent, 0o775);

        const checks = await checksFor(root, join(parent, "cache"), { host: localHost(sharedGroup) });

        expect(checks).toEqual([
          expect.objectContaining({
            name: "web-report-storage",
            status: "warn",
            recovery: "manual",
            subject: "<redacted>/projects",
            context: {
              reason: "shared-group-writable",
              path: "<redacted>/projects",
              mode: "0775",
            },
          }),
        ]);
        expect(checks[0]?.solutions[0]?.description).toContain("chmod g-w");
        expect(checks[0]?.solutions[0]?.description).toContain("<redacted>/projects");
        expect(JSON.stringify(checks)).not.toContain(root);
      });
    });

    test("fails closed as group-unproven with bounded cold account lookups when getent cannot answer", async () => {
      await withRoot(async (root) => {
        const parent = join(root, "projects");
        await mkdir(parent, { mode: 0o700 });
        await chmod(parent, 0o775);
        const calls: Array<{ readonly args: readonly string[]; readonly timeoutMs: number | undefined }> = [];
        const host: PrivateGroupHost = {
          exists: (path) => path === "/usr/bin/getent",
          run: (argv, timeoutMs) => {
            calls.push({ args: [...argv], timeoutMs });
            return undefined;
          },
          readPasswd: () => {
            throw new Error("a failing getent must not fall back to local files");
          },
          readGroup: () => {
            throw new Error("a failing getent must not fall back to local files");
          },
        };

        const checks = await checksFor(root, join(parent, "cache"), { host });

        expect(checks).toEqual([
          expect.objectContaining({
            status: "warn",
            context: { reason: "group-unproven", path: "<redacted>/projects", mode: "0775" },
          }),
        ]);
        // A failed keyed lookup short-circuits before the listings; one ~2s deadline bounds the proof.
        expect(calls.map(({ args }) => args.slice(1).join(" "))).toEqual([`passwd ${uid}`]);
        expect(calls[0]?.timeoutMs).toBeGreaterThan(0);
        expect(calls[0]?.timeoutMs).toBeLessThanOrEqual(2000);
      });
    });

    test("refuses a world-writable ancestor with its redacted path and mode", async () => {
      await withRoot(async (root) => {
        const shared = join(root, "shared");
        await mkdir(shared, { mode: 0o700 });
        await chmod(shared, 0o777);

        const checks = await checksFor(root, join(shared, "cache"), { host: localHost() });

        expect(checks[0]).toMatchObject({
          status: "warn",
          context: { reason: "world-writable", path: "<redacted>/shared", mode: "0777" },
        });
        expect(checks[0]?.solutions[0]?.description).toContain("chmod o-w");
      });
    });

    test("warns on an existing web-reports directory that is not owner-only", async () => {
      await withRoot(async (root) => {
        const cache = join(root, "cache");
        const directory = join(cache, "web-reports");
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await chmod(directory, 0o755);

        const checks = await checksFor(root, cache, { host: localHost() });

        expect(checks[0]).toMatchObject({
          status: "warn",
          context: { reason: "insecure-mode", path: "<redacted>/cache/web-reports", mode: "0755" },
        });
        expect(checks[0]?.solutions[0]?.description).toContain("chmod 700");
        expect(checks[0]?.solutions[0]?.description).toContain("<redacted>/cache/web-reports");
      });
    });

    test("refuses a symlinked existing web-reports directory", async () => {
      await withRoot(async (root) => {
        const cache = join(root, "cache");
        const target = join(root, "target");
        await mkdir(cache, { mode: 0o700 });
        await mkdir(target, { mode: 0o700 });
        await symlink(target, join(cache, "web-reports"));

        const checks = await checksFor(root, cache, { host: localHost() });

        expect(checks[0]).toMatchObject({
          status: "warn",
          context: { reason: "symlink", path: "<redacted>/cache/web-reports" },
        });
        expect(checks[0]?.solutions[0]?.description).toContain("real directory");
      });
    });

    test("passes for an existing owner-only report directory", async () => {
      await withRoot(async (root) => {
        const cache = join(root, "cache");
        await mkdir(join(cache, "web-reports"), { recursive: true, mode: 0o700 });

        const checks = await checksFor(root, cache, { host: localHost() });

        expect(checks).toEqual([
          expect.objectContaining({
            status: "pass",
            context: { path: "<redacted>/cache/web-reports" },
          }),
        ]);
      });
    });

    test("refuses a cache root owned by another user", async () => {
      await withRoot(async (root) => {
        const cache = join(root, "cache");
        await mkdir(cache, { mode: 0o700 });

        const checks = await checksFor(root, cache, { host: localHost(), euid: uid + 1 });

        expect(checks[0]).toMatchObject({
          status: "warn",
          context: { reason: "foreign-owner", path: "<redacted>/cache", mode: "0700" },
        });
      });
    });
  },
);
