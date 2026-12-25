import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { phpComposerLauncherSource } from "../src/services/php-composer-cache.ts";
import { cacheWriterCases } from "./support/cache-writer.ts";

// The launcher runs inside the PHP image. These tests run its real source on
// the host PHP against a temporary tree, with a stand-in phar whose
// `bin/composer` prints the cache directory Composer would read, or with
// `self`, the path Composer believes it runs from.
const php = Bun.which("php");
const OWNER = process.getuid?.() ?? 0;

let base = "";
let root = "";
let launcher = "";

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lando-composer-cache-")));
  root = join(base, "cache");
  fs.mkdirSync(root);
  fs.chmodSync(root, 0o1777);
  const phar = join(base, "composer.phar");
  const entry = join(base, "entry.php");
  fs.writeFileSync(
    entry,
    "<?php if (($argv[1] ?? '') === 'self') { echo $_SERVER['argv'][0]; exit; } echo getenv('COMPOSER_CACHE_DIR') ?: '(default)', ' ', $_SERVER['COMPOSER_CACHE_DIR'] ?? '(default)';",
  );
  const build = Bun.spawnSync([
    php ?? "php",
    "-d",
    "phar.readonly=0",
    "-r",
    '(new Phar($argv[1]))->addFile($argv[2], "bin/composer");',
    phar,
    entry,
  ]);
  if (build.exitCode !== 0) throw new Error(build.stderr.toString());
  launcher = join(base, "composer");
  fs.writeFileSync(launcher, phpComposerLauncherSource("8.3", root, phar), { mode: 0o755 });
});

afterEach(() => {
  fs.chmodSync(root, 0o1777);
  fs.rmSync(base, { recursive: true, force: true });
});

const composer = (cacheDir: string | undefined, ...args: ReadonlyArray<string>) => {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
  if (cacheDir !== undefined) env.COMPOSER_CACHE_DIR = cacheDir;
  const run = Bun.spawnSync([php ?? "php", launcher, ...args], { env });
  return { stdout: run.stdout.toString(), stderr: run.stderr.toString(), exitCode: run.exitCode };
};

// CI hosts ship PHP; only a developer machine without it skips.
describe.skipIf((php === null && process.env.CI === undefined) || process.platform === "win32")(
  "Composer launcher",
  () => {
    cacheWriterCases(
      "Composer",
      () => root,
      () => {
        const { stdout, stderr, exitCode } = composer(join(root, "inherited"));
        expect(exitCode).toBe(0);
        const [env, server] = stdout.split(" ");
        expect(server).toBe(env);
        return { cache: env === "(default)" ? undefined : env, stderr };
      },
    );

    test("gives Composer its own directory under the shared cache", () => {
      const { stdout, stderr, exitCode } = composer(root);
      const [env, server] = stdout.split(" ");

      expect(exitCode).toBe(0);
      expect(env).toMatch(new RegExp(`^${root}/${OWNER}-[0-9a-f]{12}$`));
      expect(server).toBe(env);
      expect(fs.statSync(env ?? "").mode & 0o777).toBe(0o700);
      expect(stderr).toBe("");
    });

    test("runs Composer as the phar, so self-update replaces the phar and keeps the launcher", () => {
      expect(composer(root, "self").stdout).toBe(join(base, "composer.phar"));
    });

    test("reuses the same directory on the next run", () => {
      expect(composer(root).stdout).toBe(composer(root).stdout);
      expect(fs.readdirSync(root)).toHaveLength(1);
    });

    test("leaves a cache directory the author set elsewhere alone", () => {
      expect(composer("/tmp/my-composer-cache")).toMatchObject({
        stdout: "/tmp/my-composer-cache /tmp/my-composer-cache",
        stderr: "",
      });
      expect(composer(undefined).stdout).toBe("(default) (default)");
      expect(fs.readdirSync(root)).toEqual([]);
    });

    test("refuses a directory that is a symlink and falls back to the default cache", () => {
      const own = composer(root).stdout.split(" ")[0] ?? "";
      fs.rmSync(own, { recursive: true });
      fs.mkdirSync(join(base, "elsewhere"));
      fs.symlinkSync(join(base, "elsewhere"), own);
      const { stdout, stderr, exitCode } = composer(root);

      expect(exitCode).toBe(0);
      expect(stdout).toBe("(default) (default)");
      expect(stderr).toContain(`Composer cannot use the shared package cache at ${own}`);
      expect(fs.readdirSync(join(base, "elsewhere"))).toEqual([]);
    });

    test.skipIf(OWNER === 0)(
      "falls back to the default cache when its directory or the root is not writable",
      () => {
        const own = composer(root).stdout.split(" ")[0] ?? "";
        fs.chmodSync(own, 0o555);
        expect(composer(root).stdout).toBe("(default) (default)");

        fs.chmodSync(own, 0o755);
        fs.rmSync(own, { recursive: true });
        fs.chmodSync(root, 0o555);
        const { stdout, stderr } = composer(root);

        expect(stdout).toBe("(default) (default)");
        expect(stderr).toContain("Composer cannot use the shared package cache");
      },
    );
  },
);
