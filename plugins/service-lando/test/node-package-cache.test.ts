import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";
import { linuxMvpCapabilities } from "@lando/provider-lando";
import { sha256Hex } from "@lando/sdk/digest";
import {
  LandofileShape,
  PortablePath,
  type ServiceConfig,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import type { ServiceTypeProjectFileInput } from "@lando/sdk/services";
import { Effect, Schema } from "effect";

import { node22ServiceType } from "../src/services/node.ts";
import {
  NODE_PACKAGE_CACHE,
  NODE_PACKAGE_CACHE_PRELOAD,
  NODE_PACKAGE_CACHE_PRELOAD_SOURCE,
  NODE_PACKAGE_CACHE_STEP_ID,
  NODE_PACKAGE_CACHE_TARGET,
  nodePackageCachePreloadSource,
  withNodePackageCachePreload,
} from "../src/services/node-package-cache.ts";
import { composeServicePlan } from "./support/compose-harness.ts";
import { acquireTempAppRoot } from "./support/live-app-scope.ts";
import { planOwnershipFixture, requireWeb } from "./support/php-ownership-stack.ts";

const metadata = {
  resolvedAt: "2026-11-23T00:00:00Z",
  source: "/srv/apps/node-cache/.lando.yml",
  runtime: 4 as const,
};

const BuildSteps = Schema.Struct({
  buildSteps: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.optionalKey(Schema.String),
        phase: Schema.optionalKey(Schema.String),
        command: Schema.Unknown,
        user: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});

const PRELOAD_OPTION = `--require=${NODE_PACKAGE_CACHE_PRELOAD}`;

const present = (path: string, text: string): ServiceTypeProjectFileInput => ({
  path,
  present: true,
  text,
  sha256: sha256Hex(text),
});

// The planner declares project files only for a catalog-owned toolchain.
const CATALOG_FILES = [present("package.json", JSON.stringify({ name: "app" }))];

const decodeService = (raw: unknown): ServiceConfig => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({ name: "node-cache", services: { web: raw } });
  const service = landofile.services?.[ServiceName.make("web")];
  if (service === undefined) throw new Error("web service missing");
  return service;
};

const composeNodePlan = (
  raw: Record<string, unknown>,
  projectFiles: ReadonlyArray<ServiceTypeProjectFileInput> = CATALOG_FILES,
): Promise<ServicePlan> =>
  composeServicePlan({
    serviceType: node22ServiceType,
    service: decodeService({ type: node22ServiceType.id, ...raw }),
    appRoot: "/srv/apps/node-cache",
    appName: "node-cache",
    serviceName: "web",
    metadata,
    projectFiles,
  });

const cacheStep = (plan: ServicePlan) =>
  (
    Schema.decodeUnknownSync(BuildSteps)(plan.extensions["@lando/core/service-features"]).buildSteps ?? []
  ).find((step) => step.id === NODE_PACKAGE_CACHE_STEP_ID);

const cacheMount = (plan: ServicePlan) =>
  plan.mounts.filter((mount) => mount.target === NODE_PACKAGE_CACHE_TARGET);

describe("shared Node package cache plan", () => {
  test("mounts the shared cache, loads the preload, and installs it in the image", async () => {
    const plan = await composeNodePlan({});

    expect(cacheMount(plan)).toEqual([
      {
        type: "volume",
        origin: "service",
        store: NODE_PACKAGE_CACHE.store,
        target: PortablePath.make(NODE_PACKAGE_CACHE_TARGET),
        readOnly: false,
      },
    ]);
    expect(plan.environment.NODE_OPTIONS).toBe(PRELOAD_OPTION);
    expect(cacheStep(plan)).toMatchObject({ phase: "build", user: "root" });
    // The preload bytes ride in the step argv, so changing them changes the image build key.
    expect(cacheStep(plan)?.command).toContain(NODE_PACKAGE_CACHE_PRELOAD_SOURCE);
    for (const name of ["npm_config_cache", "npm_config_store_dir", "pnpm_config_store_dir"]) {
      expect(plan.environment[name]).toBeUndefined();
    }
  });

  test("puts the preload ahead of an authored NODE_OPTIONS", async () => {
    const plan = await composeNodePlan({ environment: { NODE_OPTIONS: "--max-old-space-size=4096" } });

    expect(plan.environment.NODE_OPTIONS).toBe(`${PRELOAD_OPTION} --max-old-space-size=4096`);
  });

  test.each([
    { label: "packageCache is false", raw: { packageCache: false }, files: CATALOG_FILES },
    { label: "the author owns the image", raw: { image: "my/node:22" }, files: [] },
  ])("configures no shared cache when $label", async ({ raw, files }) => {
    const plan = await composeNodePlan(raw, files);

    expect(cacheMount(plan)).toEqual([]);
    expect(plan.environment.NODE_OPTIONS).toBeUndefined();
    expect(cacheStep(plan)).toBeUndefined();
  });

  test("lets an authored mount at the cache target replace the shared volume", async () => {
    const plan = await composeNodePlan({ mounts: [`/tmp/my-node-cache:${NODE_PACKAGE_CACHE_TARGET}`] });

    expect(cacheMount(plan)).toEqual([
      {
        type: "bind",
        origin: "authored",
        source: "/tmp/my-node-cache",
        target: PortablePath.make(NODE_PACKAGE_CACHE_TARGET),
        readOnly: false,
        realization: "passthrough",
      },
    ]);
    expect(plan.environment.NODE_OPTIONS).toBe(PRELOAD_OPTION);
  });
});

describe("shared Node package cache ownership", () => {
  test("keeps the cache root open to every writer when the service has a project user", async () => {
    const app = await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(acquireTempAppRoot("node-cache-owner-"), (root) =>
          planOwnershipFixture(
            root,
            { id: "node-cache-owner", services: { web: { type: "node:22", user: "1000:1000" } } },
            linuxMvpCapabilities,
          ),
        ),
      ),
    );
    const web = requireWeb(app);
    const steps =
      Schema.decodeUnknownSync(BuildSteps)(web.extensions["@lando/core/service-features"]).buildSteps ?? [];

    expect(web.projectUser).toEqual({ name: "1000", uid: 1000, gid: 1000 });
    expect(cacheStep(web)?.command).toContainEqual(
      expect.stringContaining(`install -d -o 0 -g 0 -m 1777 ${NODE_PACKAGE_CACHE_TARGET}`),
    );
    const prepare = steps.find((step) => step.id === "lando.storage:own-data-trees");
    expect(prepare?.command).toContainEqual(
      expect.stringContaining("chown -R '1000:1000' '/app/node_modules'"),
    );
    expect(prepare?.command).not.toContainEqual(expect.stringContaining(NODE_PACKAGE_CACHE_TARGET));
  });
});

describe("withNodePackageCachePreload", () => {
  test("keeps every authored NODE_OPTIONS form after the preload", () => {
    const prefix = `${PRELOAD_OPTION} `;
    expect(withNodePackageCachePreload(undefined)).toBe(PRELOAD_OPTION);
    expect(withNodePackageCachePreload("")).toBe(PRELOAD_OPTION);
    expect(withNodePackageCachePreload({ _tag: "SecretRef", reference: "node-options" })).toEqual({
      _tag: "BoundText",
      parts: [prefix, { reference: "node-options", encoding: "raw" }],
    });
    expect(
      withNodePackageCachePreload({
        _tag: "BoundText",
        parts: ["--inspect ", { reference: "token", encoding: "uri-component" }],
      }),
    ).toEqual({
      _tag: "BoundText",
      parts: [prefix, "--inspect ", { reference: "token", encoding: "uri-component" }],
    });
    expect(
      withNodePackageCachePreload({ _tag: "RouteText", parts: [{ service: "web", encoding: "raw" }] }),
    ).toEqual({ _tag: "RouteText", parts: [prefix, { service: "web", encoding: "raw" }] });
  });
});

// The preload runs inside the container. These tests run its real source
// against a temporary tree on the real filesystem; only the process identity
// and the user-namespace map are stubbed, so other uids and namespaces can be
// shown without root.
const DEFAULT_NS = "0 1000 1\n1 100000 65536";
const KEEP_ID_NS = "0 1 1000\n1000 0 1\n1001 1001 64536";
const OWNER = process.getuid?.() ?? 0;
const OTHER = OWNER + 1;

interface Sandbox {
  readonly base: string;
  readonly root: string;
  readonly pnpmRoot: string;
  readonly npmCli: string;
  readonly app: string;
}

interface PreloadRun {
  readonly script?: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?: Record<string, string>;
  readonly uid?: number;
  readonly uidMap?: string;
  readonly cwd?: string;
}

const touch = (file: string): string => {
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, "");
  return file;
};

let box: Sandbox;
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
    const base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lando-node-cache-")));
    const root = join(base, "cache");
    fs.mkdirSync(root);
    fs.chmodSync(root, 0o1777);
    const app = join(base, "app");
    fs.mkdirSync(app);
    stderr = "";
    box = {
      base,
      root,
      pnpmRoot: `${join(base, "package-managers", "pnpm")}/`,
      npmCli: touch(join(base, "usr/local/lib/node_modules/npm/bin/npm-cli.js")),
      app,
    };
  });

  afterEach(() => {
    fs.chmodSync(box.root, 0o1777);
    fs.rmSync(box.base, { recursive: true, force: true });
  });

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
    for (const name of ["npm_config_cache", "NPM_CONFIG_CACHE"]) {
      expect(runPreload({ env: { [name]: "/tmp/npm" } })).toEqual({ [name]: "/tmp/npm" });
    }
    expect(writers()).toEqual([]);
    expect(stderr).toBe("");
  });

  test("refuses a writer directory another uid owns", () => {
    // Every directory the test creates belongs to OWNER, so OTHER finds its
    // own directory already taken, as if another writer had planted it.
    expect(npmCache({ uid: OTHER })).toBeUndefined();
    expect(stderr).toContain("npm cannot use the shared package cache");
    expect(stderr).toContain("lando destroy --purge-caches");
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

  test.each([0o600, 0o770, 0o707])("rejects unsafe writer mode %i before creating npm", (mode) => {
    const cache = npmCache() ?? "";
    const writer = dirname(cache);
    fs.rmdirSync(cache);
    fs.chmodSync(writer, mode);
    try {
      expect(npmCache()).toBeUndefined();
      expect(stderr).toContain("npm cannot use the shared package cache");
    } finally {
      fs.chmodSync(writer, 0o700);
    }
    expect(fs.readdirSync(writer)).toEqual([]);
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

  test("drops a pnpm store setting an npm child inherited from pnpm", () => {
    expect(runPreload({ env: { npm_config_store_dir: `${box.root}/0-abc/pnpm` } }).npm_config_store_dir).toBe(
      undefined,
    );
  });

  test.each([
    ["10.15.0", "npm_config_store_dir", "pnpm_config_store_dir"],
    ["11.29.0", "pnpm_config_store_dir", "npm_config_store_dir"],
  ])("sets the store variable pnpm %s reads", (version, used, unused) => {
    const env = runPreload({ script: pnpmCli(version) });

    expect(env[used]).toStartWith(`${box.root}/${OWNER}-`);
    expect(env[used]).toEndWith("/pnpm");
    expect(env[unused]).toBeUndefined();
    expect(env.npm_config_cache).toBeUndefined();
  });

  const pinStore = (directory: string, version: string, text: (store: string) => string): string => {
    const store = `${box.root}/${OWNER}-0123456789ab/pnpm`;
    fs.mkdirSync(store, { recursive: true, mode: 0o700 });
    touch(join(directory, "node_modules", ".modules.yaml"));
    fs.writeFileSync(join(directory, "node_modules", ".modules.yaml"), text(`${store}/${version}`));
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
    }
  });

  test("reads the store pin from the directory pnpm is told to run in", () => {
    const site = join(box.base, "site");
    const store = pinStore(site, "v11", (pinned) => `storeDir: ${pinned}\n`);

    expect(
      runPreload({ script: pnpmCli("11.29.0"), args: ["-C", site, "install"] }).pnpm_config_store_dir,
    ).toBe(store);
  });

  test("leaves pnpm on its own default when node_modules pins a store Lando does not manage", () => {
    touch(join(box.app, "node_modules", ".modules.yaml"));
    fs.writeFileSync(
      join(box.app, "node_modules", ".modules.yaml"),
      "storeDir: /root/.local/share/pnpm/store/v10\n",
    );
    const env = runPreload({
      script: pnpmCli("10.15.0"),
      env: { npm_config_store_dir: `${box.root}/0-inherited/pnpm` },
    });

    expect(env.npm_config_store_dir).toBeUndefined();
    expect(writers()).toEqual([]);
  });

  test("never creates or borrows another writer's pinned store", () => {
    touch(join(box.app, "node_modules", ".modules.yaml"));
    fs.writeFileSync(
      join(box.app, "node_modules", ".modules.yaml"),
      `storeDir: ${box.root}/${OTHER}-0123456789ab/pnpm/v10\n`,
    );
    expect(runPreload({ script: pnpmCli("10.15.0") }).npm_config_store_dir).toBeUndefined();
    expect(writers()).toEqual([]);

    pinStore(box.app, "v10", (store) => `storeDir: ${store}\n`);
    expect(runPreload({ script: pnpmCli("10.15.0"), uid: OTHER }).npm_config_store_dir).toBeUndefined();
  });

  test("never follows a pinned store out of the cache root", () => {
    const writer = dirname(runPreload({ script: pnpmCli("10.15.0") }).npm_config_store_dir ?? "");
    const modules = touch(join(box.app, "node_modules", ".modules.yaml"));
    for (const outside of [`${box.root}/${OWNER}-0123456789ab/../../outside`, `${writer}/../../outside`]) {
      fs.writeFileSync(modules, `storeDir: ${outside}/pnpm/v10\n`);

      expect(runPreload({ script: pnpmCli("10.15.0") }).npm_config_store_dir).toBeUndefined();
      expect(fs.existsSync(join(box.base, "outside"))).toBe(false);
    }
  });
});
