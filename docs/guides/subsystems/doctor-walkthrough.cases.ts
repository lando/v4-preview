import { expect } from "bun:test";
import { chmod, mkdir, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const check = ["doctor", "--section", "lando-roots", "--format=json"];
const options = { env: { GIT_CONFIG_NOSYSTEM: "1" } };

interface Finding {
  readonly name: string;
  readonly status: string;
  readonly context: Readonly<Record<string, string>>;
  readonly solutions: ReadonlyArray<{ readonly kind: string; readonly description?: string }>;
}

const findings = (stdout: string): readonly Finding[] => JSON.parse(stdout).result.checks;

const make = (path: string, mode: number) =>
  Effect.promise(async () => {
    await mkdir(path, { recursive: true });
    await chmod(path, mode);
  });

export const cases: readonly GuideCase[] = [
  {
    id: "private-storage-passes",
    reason: "Fresh Lando roots pass the seed root and web report storage checks, which write nothing.",
    tags: ["doctor", "lando-roots"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const cache = join(context.testDir, "host", "cache");
        const run = yield* context.runCli(check, options);
        expect(run.exitCode, run.stderr).toBe(0);
        const checks = findings(run.stdout);
        expect(checks).toContainEqual(
          expect.objectContaining({
            name: "database-admin-seed-root",
            status: "pass",
            context: { path: expect.stringContaining("data") },
          }),
        );
        expect(checks).toContainEqual(
          expect.objectContaining({
            name: "web-report-storage",
            status: "pass",
            context: { path: expect.stringContaining("web-reports") },
          }),
        );
        expect(yield* Effect.promise(() => Bun.file(join(cache, "web-reports")).exists())).toBe(false);
      }),
  },
  {
    id: "private-storage-refusals",
    reason:
      "Roots other users can write warn with the reason, path, mode, and fix, and --fix leaves them alone.",
    tags: ["doctor", "lando-roots"],
    layer: "scenario",
    platforms: ["darwin", "linux"],
    run: (context) =>
      Effect.gen(function* () {
        const data = join(context.testDir, "host", "data");
        const cache = join(context.testDir, "host", "cache");
        yield* make(data, 0o777);
        yield* make(cache, 0o777);
        const run = yield* context.runCli([...check, "--fix"], options);
        expect(run.exitCode, run.stderr).toBe(0);
        const checks = findings(run.stdout);
        for (const [name, root] of [
          ["database-admin-seed-root", "data"],
          ["web-report-storage", "cache"],
        ] as const) {
          const finding = checks.find((candidate) => candidate.name === name);
          expect(finding).toMatchObject({
            status: "warn",
            recovery: "manual",
            context: { reason: "world-writable", mode: "0777" },
          });
          const path = finding?.context.path ?? "";
          expect(path.endsWith(join("host", root))).toBe(true);
          expect(finding?.solutions).toEqual([
            { kind: "manual", description: expect.stringContaining(`chmod o-w '${path}'`) },
          ]);
        }
        for (const root of [data, cache]) {
          expect((yield* Effect.promise(() => stat(root))).mode & 0o777).toBe(0o777);
        }
        expect(yield* Effect.promise(() => readdir(data))).not.toContain("db-admin");
        expect(yield* Effect.promise(() => readdir(cache))).not.toContain("web-reports");
      }),
  },
  {
    id: "global-ignore-refusal",
    reason: "An ignore directory other users can write is reported with its reason, path, and fix.",
    tags: ["doctor", "lando-roots", "git"],
    layer: "scenario",
    platforms: ["darwin", "linux"],
    run: (context) =>
      Effect.gen(function* () {
        const directory = join(context.testDir, "host", "xdg", "git");
        yield* make(directory, 0o777);
        const run = yield* context.runCli(check, options);
        expect(run.exitCode, run.stderr).toBe(0);
        const finding = findings(run.stdout).find((candidate) => candidate.name === "git-global-ignore");
        if (!Bun.which("git")) {
          expect(finding).toBeUndefined();
          return;
        }
        expect(finding).toMatchObject({
          status: "warn",
          recovery: "manual",
          context: { reason: "world-writable", mode: "0777" },
        });
        const path = finding?.context.path ?? "";
        expect(path.endsWith(join("xdg", "git"))).toBe(true);
        expect(finding?.solutions).toEqual([
          { kind: "manual", description: expect.stringContaining(`chmod o-w '${path}'`) },
        ]);
        expect(yield* Effect.promise(() => readdir(directory))).toEqual([]);
      }),
  },
];
