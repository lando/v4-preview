import { expect } from "bun:test";
import { chmod, lstat, mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";
import { retainedCheckpoint } from "../cli/retained-checkpoint-case-support.ts";

const check = ["doctor", "--section", "lando-roots", "--format=json"];
const options = { env: { GIT_CONFIG_NOSYSTEM: "1" } };

const setup = [
  "setup",
  "--no-interactive",
  "--skip-provider",
  "--skip-proxy",
  "--skip-install-ca",
  "--skip-file-sync",
  "--skip-shell-integration",
  "--format=json",
];

interface Finding {
  readonly name: string;
  readonly status: string;
  readonly recovery?: string;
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
    id: "retained-checkpoint",
    reason: "Doctor reports a missing folder's only backup and offers inspection, not deletion.",
    tags: ["doctor", "missing-app-roots"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const { root, id, file } = yield* retainedCheckpoint(context.testDir);
        const run = yield* context.runCli(["doctor", "--section", "missing-app-roots", "--format=json"]);
        expect(run.exitCode, run.stderr).toBe(0);
        expect(findings(run.stdout).filter((check) => check.name === "missing-app-root")).toMatchObject([
          {
            status: "warn",
            recovery: "manual",
            context: { appRoot: root, checkpoints: [id] },
            solutions: [{ kind: "manual", command: "lando apps:gc" }],
          },
        ]);
        expect(yield* Effect.promise(() => Bun.file(file).exists())).toBe(true);
      }),
  },
  {
    id: "disabled-plugin-names",
    reason: "Doctor distinguishes disabled plugins from unmatched names in the current catalog.",
    tags: ["doctor", "plugins"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const conf = join(context.testDir, "catalog-config");
        yield* Effect.promise(() =>
          Bun.write(
            join(conf, "config.yml"),
            'disablePlugins: [" @lando/ca-mkcert ", "missing-plugin", "missing-plugin", " "]\n',
          ),
        );
        const run = yield* context.runCli(["doctor", "--section", "provider", "--format=json"], {
          env: { LANDO_USER_CONF_ROOT: conf },
        });
        const catalog = findings(run.stdout).filter((check) => check.name === "plugin-catalog");
        expect(catalog.filter((check) => check.context.tag === "UnknownDisabledPlugin")).toMatchObject([
          { subject: "missing-plugin", status: "warn" },
        ]);
        expect(catalog).toContainEqual(
          expect.objectContaining({ subject: "@lando/ca-mkcert", status: "pass" }),
        );
      }),
  },
  {
    id: "plugin-catalog-truncated",
    reason:
      "Doctor reports omitted catalog diagnostics even when the metadata check covers the retained entries.",
    tags: ["doctor", "plugins"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const data = join(context.testDir, "catalog-data");
        const invalidEntries = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`broken-${i}`, {}]));
        yield* Effect.promise(() =>
          Bun.write(join(data, "plugins", "registry.json"), JSON.stringify(invalidEntries)),
        );
        const run = yield* context.runCli(["doctor", "--section", "provider", "--format=json"], {
          env: { LANDO_USER_DATA_ROOT: data },
        });
        expect(
          findings(run.stdout).filter((check) => check.name === "plugin-catalog-truncated"),
        ).toMatchObject([{ status: "warn", context: { message: expect.stringContaining("100") } }]);
      }),
  },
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
  {
    id: "private-storage-repair",
    reason:
      "Doctor and setup offer to fix a default data root other users can write and change nothing unasked.",
    tags: ["doctor", "lando-roots", "setup"],
    layer: "scenario",
    platforms: ["darwin", "linux"],
    run: (context) =>
      Effect.gen(function* () {
        // The repair only covers roots at their platform-default locations, so point the
        // defaults at a temporary home instead of the harness's overridden roots.
        const home = join(context.testDir, "home");
        const base = {
          HOME: home,
          XDG_DATA_HOME: join(home, ".local", "share"),
          XDG_CACHE_HOME: join(home, ".cache"),
          XDG_CONFIG_HOME: join(home, ".config"),
        };
        const { roots } = makeLandoPaths({
          env: base,
          platform: process.platform,
          sources: { user: false, env: false },
        });
        const env = {
          ...base,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
          LANDO_USER_DATA_ROOT: roots.userDataRoot,
          LANDO_USER_CACHE_ROOT: roots.userCacheRoot,
          LANDO_USER_CONF_ROOT: roots.userConfRoot,
        };
        yield* make(roots.userDataRoot, 0o777);
        const seed = (stdout: string) =>
          findings(stdout).find((candidate) => candidate.name === "database-admin-seed-root");

        const offered = yield* context.runCli(check, { env });
        expect(offered.exitCode, offered.stderr).toBe(0);
        expect(seed(offered.stdout)).toMatchObject({
          status: "warn",
          recovery: "automatic",
          context: { reason: "world-writable", mode: "0777" },
          solutions: [{ kind: "manual", description: expect.stringContaining("lando doctor --fix") }],
        });

        const skipped = yield* context.runCli([...check, "--fix"], { env });
        expect(skipped.exitCode, skipped.stderr).toBe(0);
        expect(seed(skipped.stdout)).toMatchObject({
          status: "warn",
          context: { fixOutcome: "skipped-manual" },
          solutions: [{ kind: "manual", description: expect.stringContaining("lando setup --yes") }],
        });
        expect((yield* Effect.promise(() => stat(roots.userDataRoot))).mode & 0o777).toBe(0o777);

        const preview = yield* context.runCli([...setup, "--dry-run", "--yes"], { env });
        expect(preview.exitCode, preview.stderr).toBe(0);
        expect(JSON.parse(preview.stdout).result.changes).toContainEqual(
          expect.objectContaining({
            change: expect.objectContaining({
              id: "core:repair-root-privacy",
              stage: "lando-roots",
              requirement: "recommended",
            }),
            approval: "approved",
            approvedBy: ["--yes"],
          }),
        );

        // Without --yes a run that cannot ask skips the recommended change and still succeeds.
        const unapproved = yield* context.runCli(setup, { env });
        expect(unapproved.exitCode, unapproved.stderr).toBe(0);
        expect(JSON.parse(unapproved.stdout).warnings).toContainEqual(
          expect.objectContaining({
            code: "LANDO_HOST_CHANGE_SKIPPED",
            context: expect.objectContaining({ change: "core:repair-root-privacy" }),
          }),
        );
        expect((yield* Effect.promise(() => stat(roots.userDataRoot))).mode & 0o777).toBe(0o777);
      }),
  },
  {
    id: "loose-and-strict-umask",
    reason:
      "Under umask 0002 nothing Lando creates in its roots is writable by other users, and 0077 still works.",
    tags: ["doctor", "lando-roots", "setup"],
    layer: "scenario",
    platforms: ["darwin", "linux"],
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          writeFile(
            join(context.testDir, ".lando.yml"),
            "name: umask\nservices:\n  web:\n    type: node:22\n",
          ),
        );
        const previous = process.umask();
        yield* Effect.addFinalizer(() => Effect.sync(() => process.umask(previous)));
        for (const umask of [0o002, 0o077]) {
          process.umask(umask);
          const host = join(context.testDir, `host-${umask}`);
          const env = {
            ...options.env,
            LANDO_USER_DATA_ROOT: join(host, "data"),
            LANDO_USER_CACHE_ROOT: join(host, "cache"),
            LANDO_USER_CONF_ROOT: join(host, "config"),
          };
          for (const command of [
            setup,
            ["config", "set", "router.portHelper", "false"],
            ["global:config", "set", "services.mail.type", "mailpit"],
            ["app:cache:refresh"],
            ["plugin:trust", "@example/plugin"],
          ]) {
            const run = yield* context.runCli(command, { env });
            expect(run.exitCode, `${command[0]}: ${run.stderr}`).toBe(0);
          }
          const entries = yield* Effect.promise(async () => {
            const found = [".", ...(await readdir(host, { recursive: true }))];
            return Promise.all(found.map(async (path) => ({ path, info: await lstat(join(host, path)) })));
          });
          const paths = entries.map(({ path }) => path);
          for (const path of ["data/setup/readiness.json", "data/global/.lando.yml", "config/config.yml"])
            expect(paths).toContain(path);
          expect(paths.some((path) => path.endsWith("commands.bin"))).toBe(true);
          expect(
            entries
              .filter(({ info }) => !info.isSymbolicLink() && (info.mode & 0o022) !== 0)
              .map(({ path }) => path),
          ).toEqual([]);
        }
      }),
  },
];
