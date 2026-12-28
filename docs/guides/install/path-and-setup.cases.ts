import { expect } from "bun:test";
import { chmod, lstat, mkdir, readdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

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
const options = { env: { GIT_CONFIG_NOSYSTEM: "1" } };
const code = "LANDO_GIT_GLOBAL_IGNORE_NOT_WRITTEN";

interface Warning {
  readonly code: string;
  readonly message?: string;
  readonly remediation?: string;
  readonly context?: Readonly<Record<string, string>>;
}

interface Finding {
  readonly name: string;
  readonly status: string;
  readonly context: Readonly<Record<string, string>>;
}

const warnings = (stdout: string): readonly Warning[] => JSON.parse(stdout).warnings;

export const cases: readonly GuideCase[] = [
  {
    id: "setup-global-ignore-warning",
    reason:
      "Setup warns with the reason, path, and fix for an unsafe ignore file and stays quiet when excludes are off.",
    tags: ["setup", "git"],
    layer: "scenario",
    platforms: ["darwin", "linux"],
    run: (context) =>
      Effect.gen(function* () {
        const directory = join(context.testDir, "host", "xdg", "git");
        yield* Effect.promise(async () => {
          await mkdir(directory, { recursive: true });
          await chmod(directory, 0o777);
        });
        const refused = yield* context.runCli(setup, options);
        expect(refused.exitCode, refused.stderr).toBe(0);
        const reported = warnings(refused.stdout).filter((warning) => warning.code === code);
        if (!Bun.which("git")) {
          expect(reported).toEqual([]);
          return;
        }
        expect(reported).toHaveLength(1);
        expect(reported[0]?.context?.reason).toBe("world-writable");
        const path = reported[0]?.context?.path ?? "";
        expect(path.endsWith(join("xdg", "git"))).toBe(true);
        expect(reported[0]?.remediation).toContain(`chmod o-w '${path}'`);
        expect(yield* Effect.promise(() => readdir(directory))).toEqual([]);

        yield* Effect.promise(async () => {
          await chmod(directory, 0o755);
          await Bun.write(join(context.testDir, "host", "gitconfig"), "[core]\n\texcludesFile =\n");
        });
        const disabled = yield* context.runCli(setup, options);
        expect(disabled.exitCode, disabled.stderr).toBe(0);
        expect(warnings(disabled.stdout).filter((warning) => warning.code === code)).toEqual([]);
        expect(yield* Effect.promise(() => readdir(directory))).toEqual([]);
      }),
  },
  {
    id: "setup-unmanaged-global-ignore",
    reason:
      "A symlinked ignore file Lando won't edit passes once it covers the rules and names the missing ones.",
    tags: ["setup", "git"],
    layer: "scenario",
    platforms: ["darwin", "linux"],
    run: (context) =>
      Effect.gen(function* () {
        const directory = join(context.testDir, "host", "xdg", "git");
        const target = join(context.testDir, "dotfiles", "ignore");
        const rules = [".lando.local.yml", ".lando.local.ts", ".lando.user.yml", ".lando.user.ts"];
        const write = (names: readonly string[]) => Bun.write(target, `${names.join("\n")}\n`);
        yield* Effect.promise(async () => {
          await mkdir(directory, { recursive: true });
          await write(rules);
          await symlink(target, join(directory, "ignore"));
        });
        const doctor = ["doctor", "--section", "lando-roots", "--format=json"];
        const finding = (stdout: string): Finding | undefined =>
          (JSON.parse(stdout).result.checks as readonly Finding[]).find(
            (candidate) => candidate.name === "git-global-ignore",
          );

        const covered = yield* context.runCli(setup, options);
        expect(covered.exitCode, covered.stderr).toBe(0);
        expect(warnings(covered.stdout).filter((warning) => warning.code === code)).toEqual([]);
        const passing = yield* context.runCli(doctor, options);
        expect(passing.exitCode, passing.stderr).toBe(0);
        if (!Bun.which("git")) {
          expect(finding(passing.stdout)).toBeUndefined();
          return;
        }
        expect(finding(passing.stdout)).toMatchObject({
          status: "pass",
          context: {
            managed: "no",
            reason: "symlink",
            path: expect.stringContaining(join("xdg", "git", "ignore")),
            targetPath: expect.stringContaining(join("dotfiles", "ignore")),
          },
        });

        const partial = rules.slice(0, 2);
        const missing = rules.slice(2).join(", ");
        yield* Effect.promise(() => write(partial));
        const warned = yield* context.runCli(setup, options);
        expect(warned.exitCode, warned.stderr).toBe(0);
        const reported = warnings(warned.stdout).filter((warning) => warning.code === code);
        expect(reported).toHaveLength(1);
        const editable = reported[0]?.context?.targetPath ?? "";
        expect(reported[0]?.context).toMatchObject({
          reason: "symlink",
          missing,
          path: expect.stringContaining(join("xdg", "git", "ignore")),
          targetPath: expect.stringContaining(join("dotfiles", "ignore")),
        });
        expect(reported[0]?.remediation).toContain(`'${editable}'`);
        expect(reported[0]?.remediation).toContain(missing);
        const failing = yield* context.runCli(doctor, options);
        expect(failing.exitCode, failing.stderr).toBe(0);
        expect(finding(failing.stdout)).toMatchObject({
          status: "warn",
          subject: expect.stringContaining(join("dotfiles", "ignore")),
          context: {
            managed: "no",
            reason: "symlink",
            missing,
            path: expect.stringContaining(join("xdg", "git", "ignore")),
            targetPath: expect.stringContaining(join("dotfiles", "ignore")),
          },
          solutions: [{ kind: "manual", description: expect.stringContaining(missing) }],
        });
        expect(yield* Effect.promise(() => Bun.file(target).text())).toBe(`${partial.join("\n")}\n`);
        expect((yield* Effect.promise(() => lstat(join(directory, "ignore")))).isSymbolicLink()).toBe(true);
      }),
  },
  {
    id: "setup-home-repository-global-ignore",
    reason:
      "A home directory that is a Git repository leaves the ignore file to you and still checks its rules.",
    tags: ["setup", "git"],
    layer: "scenario",
    platforms: ["darwin", "linux"],
    run: (context) =>
      Effect.gen(function* () {
        if (!Bun.which("git")) return;
        const home = join(context.testDir, "home");
        const directory = join(home, ".config", "git");
        const target = join(directory, "ignore");
        const env = {
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
          HOME: home,
          XDG_CONFIG_HOME: join(home, ".config"),
        };
        const rules = [".lando.local.yml", ".lando.local.ts", ".lando.user.yml", ".lando.user.ts"];
        const write = (names: readonly string[]) => Bun.write(target, `${names.join("\n")}\n`);
        yield* Effect.promise(async () => {
          await mkdir(directory, { recursive: true });
          await write(rules);
        });
        const init = Bun.spawnSync(["git", "init", "--quiet", home], { env: { ...process.env, ...env } });
        expect(init.exitCode, init.stderr.toString()).toBe(0);
        const doctor = ["doctor", "--section", "lando-roots", "--format=json"];
        const finding = (stdout: string): Finding | undefined =>
          (JSON.parse(stdout).result.checks as readonly Finding[]).find(
            (candidate) => candidate.name === "git-global-ignore",
          );

        const covered = yield* context.runCli(setup, { env });
        expect(covered.exitCode, covered.stderr).toBe(0);
        expect(warnings(covered.stdout).filter((warning) => warning.code === code)).toEqual([]);
        const passing = yield* context.runCli(doctor, { env });
        expect(passing.exitCode, passing.stderr).toBe(0);
        expect(finding(passing.stdout)).toMatchObject({
          status: "pass",
          context: {
            managed: "no",
            reason: "inside-git-worktree",
            targetPath: expect.stringContaining(join(".config", "git", "ignore")),
          },
        });

        const partial = rules.slice(0, 2);
        const missing = rules.slice(2).join(", ");
        yield* Effect.promise(() => write(partial));
        const warned = yield* context.runCli(setup, { env });
        expect(warned.exitCode, warned.stderr).toBe(0);
        const reported = warnings(warned.stdout).filter((warning) => warning.code === code);
        expect(reported).toHaveLength(1);
        const editable = reported[0]?.context?.targetPath ?? "";
        expect(editable.endsWith(join(".config", "git", "ignore"))).toBe(true);
        expect(reported[0]?.context?.reason).toBe("inside-git-worktree");
        expect(reported[0]?.context?.missing).toBe(missing);
        expect(reported[0]?.remediation).toContain(`'${editable}'`);
        expect(yield* Effect.promise(() => Bun.file(target).text())).toBe(`${partial.join("\n")}\n`);
      }),
  },
  {
    id: "setup-unsafe-git-config-include",
    reason: "An included global Git config file other users could replace stops the edit and is named.",
    tags: ["setup", "git"],
    layer: "scenario",
    platforms: ["darwin", "linux"],
    run: (context) =>
      Effect.gen(function* () {
        if (!Bun.which("git")) return;
        const shared = join(context.testDir, "shared");
        const include = join(shared, "extra.gitconfig");
        yield* Effect.promise(async () => {
          await mkdir(shared, { recursive: true });
          await chmod(shared, 0o777);
          await Bun.write(include, "[user]\n\tname = Example\n");
          await Bun.write(join(context.testDir, "host", "gitconfig"), `[include]\n\tpath = ${include}\n`);
        });
        const run = yield* context.runCli(setup, options);
        expect(run.exitCode, run.stderr).toBe(0);
        const reported = warnings(run.stdout).filter((warning) => warning.code === code);
        expect(reported).toHaveLength(1);
        const path = reported[0]?.context?.path ?? "";
        expect(reported[0]?.context?.reason).toBe("world-writable");
        expect(path.endsWith(join("shared"))).toBe(true);
        expect(reported[0]?.context?.mode).toBe("0777");
        expect(reported[0]?.message).toContain(path);
        expect(reported[0]?.message).toContain(join("shared", "extra.gitconfig"));
        expect(reported[0]?.remediation).toContain(`chmod o-w '${path}'`);
        expect(reported[0]?.remediation).not.toContain(`chmod o-w '${include}'`);
        const ignore = join(context.testDir, "host", "xdg", "git", "ignore");
        expect(yield* Effect.promise(() => Bun.file(ignore).exists())).toBe(false);
      }),
  },
  {
    id: "shellenv-after-interrupted-update",
    reason: "PATH setup accepts the binary an interrupted update left in place and refuses any other.",
    tags: ["shellenv", "update"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const data = join(context.testDir, "interrupted-update");
        const bin = join(data, "custom-bin");
        const executable = join(bin, process.platform === "win32" ? "lando.exe" : "lando");
        const identity = (bytes: string) => ({
          sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
          size: bytes.length,
        });
        yield* Effect.promise(() =>
          Bun.write(
            join(data, "install", "record.json"),
            JSON.stringify({
              version: 1,
              data: {
                executable: {
                  path: executable,
                  ...identity("installed"),
                  channel: "stable",
                  platform: "linux-x64",
                  pending: { ...identity("replacement"), releaseVersion: "4.3.0" },
                },
                shellProfiles: [],
              },
            }),
          ),
        );
        const shellenv = Effect.fnUntraced(function* (bytes: string) {
          yield* Effect.promise(() => Bun.write(executable, bytes));
          return yield* context.runCli("lando shellenv --shell=posix --format=json", {
            env: { LANDO_USER_DATA_ROOT: data },
          });
        });

        for (const bytes of ["installed", "replacement"]) {
          const output = yield* shellenv(bytes);
          expect(output.exitCode, output.stderr).toBe(0);
          expect(output.stdout).toContain(JSON.stringify(bin).slice(1, -1));
        }
        const foreign = yield* shellenv("something else");
        expect(foreign.exitCode).toBe(1);
        expect(foreign.stdout + foreign.stderr).toContain("digest-mismatch");
      }),
  },
];
