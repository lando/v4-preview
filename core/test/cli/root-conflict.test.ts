import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("app commands refuse conflicting cache roots without writing to the default cache; version still works", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-root-conflict-"));
  try {
    const app = join(root, "app");
    const defaultCache = join(root, "default-cache");
    const landoCache =
      process.platform === "darwin"
        ? join(root, "Library", "Caches", "Lando")
        : process.platform === "win32"
          ? join(root, "Lando", "Cache")
          : join(defaultCache, "lando");
    await mkdir(app);
    await mkdir(landoCache, { recursive: true });
    await Bun.write(join(app, ".lando.yml"), "name: demo\nservices: {}\n");
    const env = {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      LOCALAPPDATA: root,
      XDG_CACHE_HOME: defaultCache,
      LANDO_USER_CONF_ROOT: join(root, "config"),
      LANDO_USER_DATA_ROOT: join(root, "data"),
      LANDO_USER_CACHE_ROOT: join(root, "first"),
      LANDO_CONFIG__USER_CACHE_ROOT: join(root, "second"),
    };
    const entry = resolve(import.meta.dirname, "../../bin/lando.ts");
    const run = async (...args: string[]) => runIn(app, ...args);
    const runIn = async (cwd: string, ...args: string[]) => {
      const child = Bun.spawn([process.execPath, entry, ...args], {
        cwd,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { code, stdout, stderr };
    };
    const refused = await run("info", "--format=json");
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.stdout)).toMatchObject({
      ok: false,
      error: {
        _tag: "ConfigError",
        issues: [{ path: ["userCacheRoot"], reason: "env-conflict" }],
      },
    });
    const version = await run("version");
    expect(version.code).toBe(0);
    expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    // Outside an app no command index is read, so help lists built-ins and each command refuses for itself.
    const help = await runIn(root, "help");
    expect(help.code, help.stderr).toBe(0);
    expect(help.stdout).toContain("app:start");
    const shellenv = await runIn(root, "shellenv", "--format=json");
    expect(shellenv.code).toBe(1);
    expect(JSON.parse(shellenv.stdout)).toMatchObject({
      command: "meta:shellenv",
      error: { _tag: "ConfigError", issues: [{ path: ["userCacheRoot"], reason: "env-conflict" }] },
    });
    expect(await readdir(landoCache)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
