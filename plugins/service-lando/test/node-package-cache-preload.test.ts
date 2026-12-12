import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";
import { nodePackageCachePreloadSource } from "../src/services/node-package-cache.ts";
import { cacheWriterCases, hostUidMap } from "./support/cache-writer.ts";

// The preload runs inside the container. These tests run its real source
// against a temporary tree on the real filesystem; only the process identity
// and the user-namespace map are stubbed, so other uids and namespaces can be
// shown without root.
const DEFAULT_NS = "0 1000 1\n1 100000 65536";
const KEEP_ID_NS = "0 1 1000\n1000 0 1\n1001 1001 64536";
const OWNER = process.getuid?.() ?? 0;
const OTHER = OWNER + 1;

interface PreloadRun {
  readonly script?: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?: Record<string, string>;
  readonly uid?: number;
  readonly uidMap?: string;
  readonly cwd?: string;
}

const touch = (file: string, text = ""): string => {
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};

const sandbox = () => {
  const base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lando-node-cache-")));
  const root = join(base, "cache");
  fs.mkdirSync(root);
  fs.chmodSync(root, 0o1777);
  const app = join(base, "app");
  fs.mkdirSync(app);
  const pnpmRoot = `${join(base, "package-managers", "pnpm")}/`;
  const npmCli = touch(join(base, "usr/local/lib/node_modules/npm/bin/npm-cli.js"));
  return { base, root, app, pnpmRoot, npmCli } as const;
};

let box: ReturnType<typeof sandbox>;
let stderr = "";

const pnpmCli = (version: string) => touch(`${box.pnpmRoot}${version}/package/bin/pnpm.cjs`);

const runPreload = (run: PreloadRun = {}): Record<string, string> => {
  const env: Record<string, string> = { ...run.env };
  const readFileSync = (file: fs.PathOrFileDescriptor, options?: unknown) =>
    file === "/proc/self/uid_map"
      ? (run.uidMap ?? DEFAULT_NS)
      : Reflect.apply(fs.readFileSync, fs, [file, options]);
  const modules: Record<string, unknown> = {
    "node:fs": { ...fs, readFileSync },
    "node:path": path,
    "node:crypto": crypto,
  };
  const stub = {
    argv: ["/usr/local/bin/node", run.script ?? box.npmCli, ...(run.args ?? [])],
    env,
    cwd: () => run.cwd ?? box.app,
    geteuid: () => run.uid ?? OWNER,
    stderr: { write: (text: string) => (stderr += text) },
  };
  runInNewContext(nodePackageCachePreloadSource(box.root, box.pnpmRoot), {
    process: stub,
    require: (id: string) => modules[id],
  });
  return env;
};

const npmCache = (run: PreloadRun = {}) => runPreload(run).npm_config_cache;
const writers = () => fs.readdirSync(box.root).sort();

describe.skipIf(process.platform === "win32")("node package cache preload", () => {
  beforeEach(() => {
    box = sandbox();
    stderr = "";
  });

  afterEach(() => {
    fs.chmodSync(box.root, 0o1777);
    fs.rmSync(box.base, { recursive: true, force: true });
  });

  cacheWriterCases(
    "npm",
    () => box.root,
    () => ({
      cache: npmCache({ uidMap: hostUidMap, env: { npm_config_cache: `${box.root}/inherited/npm` } }),
      stderr,
    }),
  );

  test("gives an npm writer its own directory under the shared root", () => {
    const cache = npmCache();

    expect(cache).toStartWith(`${box.root}/${OWNER}-`);
    expect(cache).toEndWith("/npm");
    for (const dir of [cache ?? "", dirname(cache ?? "")]) {
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    }
  });

  test("shares one directory between writers with the same uid and namespace", () => {
    expect(npmCache()).toBe(npmCache());
    expect(npmCache({ uidMap: KEEP_ID_NS })).toBe(npmCache({ uidMap: KEEP_ID_NS }));
  });

  test("separates writers by user namespace", () => {
    expect(npmCache()).not.toBe(npmCache({ uidMap: KEEP_ID_NS }));
    expect(writers()).toHaveLength(2);
  });

  test("follows a symlinked npx bin to the npm CLI", () => {
    const npx = join(box.base, "usr/local/bin/npx");
    fs.mkdirSync(dirname(npx), { recursive: true });
    fs.symlinkSync(touch(join(dirname(box.npmCli), "npx-cli.js")), npx);

    expect(npmCache({ script: npx })).toStartWith(`${box.root}/${OWNER}-`);
  });

  test("leaves processes that are not a package manager alone", () => {
    const env = runPreload({ script: touch(join(box.app, "server.js")), env: { PORT: "3000" } });

    expect(env).toEqual({ PORT: "3000" });
    expect(writers()).toEqual([]);
    expect(stderr).toBe("");
  });

  test("changes nothing when the program path cannot be resolved", () => {
    const env = runPreload({ script: join(box.base, "missing.js"), env: { PORT: "3000" } });

    expect(env).toEqual({ PORT: "3000" });
    expect(writers()).toEqual([]);
  });

  test("never changes a cache the author pointed elsewhere, in any letter case", () => {
    const authored = { NPM_CONFIG_CACHE: "/tmp/npm" };
    const inherited = { npm_config_cache: `${box.root}/inherited/npm` };
    expect(runPreload({ env: { ...authored, ...inherited } })).toEqual(authored);
    expect(runPreload({ env: { ...inherited, ...authored } })).toEqual(authored);
    expect(npmCache({ env: { npm_config_cache: "/tmp/npm" } })).toBe("/tmp/npm");
    expect(writers()).toEqual([]);
    expect(stderr).toBe("");
  });

  test("refuses a writer directory another uid owns", () => {
    // Every directory the test creates belongs to OWNER, so OTHER finds its
    // own directory already taken, as if another writer had planted it.
    expect(npmCache({ uid: OTHER })).toBeUndefined();
    expect(stderr).toContain("npm cannot use the shared package cache");
    expect(stderr).toContain("default");
  });

  test("refuses a writer directory that is a symlink", () => {
    const own = npmCache() ?? "";
    const writer = dirname(own);
    fs.rmSync(writer, { recursive: true });
    fs.mkdirSync(join(box.base, "elsewhere"));
    fs.symlinkSync(join(box.base, "elsewhere"), writer);

    expect(npmCache()).toBeUndefined();
    expect(fs.readdirSync(join(box.base, "elsewhere"))).toEqual([]);
  });

  test("drops a cache inherited from a writer it cannot use", () => {
    const parent = npmCache() ?? "";

    expect(npmCache({ uid: OTHER, env: { npm_config_cache: parent } })).toBeUndefined();
    expect(npmCache({ uidMap: KEEP_ID_NS, env: { npm_config_cache: parent } })).not.toBe(parent);
  });

  test("rejects a writable npm cache below a read-only writer directory", () => {
    const writer = dirname(npmCache() ?? "");
    fs.chmodSync(writer, 0o555);
    try {
      expect(npmCache()).toBeUndefined();
      expect(stderr).toContain("npm cannot use the shared package cache");
    } finally {
      fs.chmodSync(writer, 0o700);
    }
  });

  test.skipIf(OWNER === 0)("keeps the manager default when its directory or the root is not writable", () => {
    fs.chmodSync(npmCache() ?? "", 0o555);
    expect(npmCache()).toBeUndefined();

    fs.chmodSync(box.root, 0o555);
    expect(npmCache({ uidMap: KEEP_ID_NS })).toBeUndefined();
    expect(
      npmCache({ uidMap: KEEP_ID_NS, env: { npm_config_cache: `${box.root}/${OWNER}-inherited/npm` } }),
    ).toBeUndefined();
  });

  test("npm drops only managed pnpm store aliases", () => {
    const dir = `${box.root}/0-abc/pnpm`;
    const authored = { npm_config_cache: "/tmp/npm", Npm_Config_Store_Dir: "/tmp/store" };
    const inherited = { npm_config_store_dir: dir, NPM_CONFIG_STORE_DIR: dir, Pnpm_Config_Store_Dir: dir };
    expect(runPreload({ env: { ...authored, ...inherited } })).toEqual(authored);
  });

  test.each([
    ["9.15.0", "npm_config_store_dir", "v3"],
    ["10.15.0", "npm_config_store_dir", "v10"],
    ["11.29.0", "pnpm_config_store_dir", "v11"],
  ])("pnpm %s reuses a private store even under a permissive umask", (version, key, leaf) => {
    const script = pnpmCli(version);
    const env = runPreload({ script });
    const store = `${env[key]}/${leaf}`;
    expect(Object.keys(env)).toEqual([key]);
    expect(env[key]).toStartWith(`${box.root}/${OWNER}-`);
    expect(env[key]).toEndWith("/pnpm");
    expect(fs.statSync(store).mode & 0o777).toBe(0o700);
    touch(join(box.app, "node_modules", ".modules.yaml"), `storeDir: ${store}\n`);
    expect(runPreload({ script })).toEqual(env);
    expect(stderr).toBe("");
  });

  const pinStore = (directory: string, version: string, text: (store: string) => string): string => {
    const store = `${box.root}/${OWNER}-0123456789ab/pnpm`;
    fs.mkdirSync(store, { recursive: true, mode: 0o700 });
    touch(join(directory, "node_modules", ".modules.yaml"), text(`${store}/${version}`));
    return store;
  };

  test("keeps the store an existing node_modules was installed from", () => {
    const nested = join(box.app, "packages", "web");
    fs.mkdirSync(nested, { recursive: true });
    for (const text of [
      (store: string) => `layoutVersion: 5\nstoreDir: ${store}\nvirtualStoreDir: .pnpm\n`,
      (store: string) => JSON.stringify({ layoutVersion: 5, storeDir: store }, null, 2),
    ]) {
      const store = pinStore(box.app, "v10", text);
      expect(runPreload({ script: pnpmCli("10.15.0"), cwd: nested }).npm_config_store_dir).toBe(store);
      expect(fs.existsSync(join(store, "v10"))).toBe(false);
    }
  });

  test("reads the store pin from the directory pnpm is told to run in", () => {
    const site = join(box.base, "site");
    const store = pinStore(site, "v11", (pinned) => `storeDir: ${pinned}\n`);

    const env = runPreload({ script: pnpmCli("11.29.0"), args: ["-C", site, "install"] });
    expect(env.pnpm_config_store_dir).toBe(store);
  });

  test.each(["symlink", "group-writable"])("rejects a %s pinned store version", (kind) => {
    const store = pinStore(box.app, "v10", (pinned) => `storeDir: ${pinned}\n`);
    const leaf = join(store, "v10");
    if (kind === "symlink") fs.symlinkSync(box.app, leaf);
    else {
      fs.mkdirSync(leaf);
      fs.chmodSync(leaf, 0o770);
    }
    const script = pnpmCli("10.15.0");
    const env = { NPM_CONFIG_STORE_DIR: "/tmp/authored" };
    expect(runPreload({ script, env })).toEqual(env);
    expect(stderr).toBe("");
    expect(runPreload({ script }).npm_config_store_dir).toBeUndefined();
    expect(stderr).toMatch(/^lando: pnpm .*using the default cache\.\n$/);
  });

  test("leaves pnpm on its own default when node_modules pins a store Lando does not manage", () => {
    touch(join(box.app, "node_modules", ".modules.yaml"), "storeDir: /root/.local/share/pnpm/store/v10\n");
    const env = { npm_config_store_dir: `${box.root}/0-inherited/pnpm` };

    expect(runPreload({ script: pnpmCli("10.15.0"), env }).npm_config_store_dir).toBeUndefined();
    expect(writers()).toEqual([]);
  });

  test("never creates or borrows another writer's pinned store", () => {
    const store = `${box.root}/${OTHER}-0123456789ab/pnpm`;
    touch(join(box.app, "node_modules", ".modules.yaml"), `storeDir: ${store}/v10\n`);
    expect(runPreload({ script: pnpmCli("10.15.0") }).npm_config_store_dir).toBeUndefined();
    expect(writers()).toEqual([]);
    expect(stderr).toStartWith("lando: pnpm ");
    expect(stderr).toContain(store);
    expect(stderr.split("\n")).toHaveLength(2);

    pinStore(box.app, "v10", (pinned) => `storeDir: ${pinned}\n`);
    expect(runPreload({ script: pnpmCli("10.15.0"), uid: OTHER }).npm_config_store_dir).toBeUndefined();
  });

  test("never follows a pinned store out of the cache root", () => {
    const writer = dirname(runPreload({ script: pnpmCli("10.15.0") }).npm_config_store_dir ?? "");
    for (const outside of [`${box.root}/${OWNER}-0123456789ab/../../outside`, `${writer}/../../outside`]) {
      touch(join(box.app, "node_modules", ".modules.yaml"), `storeDir: ${outside}/pnpm/v10\n`);

      expect(runPreload({ script: pnpmCli("10.15.0") }).npm_config_store_dir).toBeUndefined();
      expect(fs.existsSync(join(box.base, "outside"))).toBe(false);
    }
  });
});
