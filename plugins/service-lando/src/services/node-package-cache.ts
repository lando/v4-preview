import { type EnvironmentValue, PortablePath, landoCacheStoreName } from "@lando/sdk/schema";
import type { ServiceBuildStepIntent, ServiceFeatureDefinition } from "@lando/sdk/services";
import { Schema } from "effect";
import { serviceFeatureApply } from "./_feature-helpers.ts";
import { PACKAGE_MANAGER_INSTALL_ROOT } from "./node-package-manager-install.ts";

export const NODE_PACKAGE_CACHE_FEATURE_ID = "service-lando.node-package-cache" as const;
export const NODE_PACKAGE_CACHE_STEP_ID = `${NODE_PACKAGE_CACHE_FEATURE_ID}:preload` as const;
export const NODE_PACKAGE_CACHE_TARGET = "/var/lib/lando/node-cache" as const;
const PRELOAD_DIR = "/usr/local/lib/lando";
export const NODE_PACKAGE_CACHE_PRELOAD = `${PRELOAD_DIR}/node-package-cache.cjs` as const;

const NODE_PACKAGE_CACHE_KEY = "node-packages";

export const NODE_PACKAGE_CACHE = {
  store: landoCacheStoreName(NODE_PACKAGE_CACHE_KEY),
  target: PortablePath.make(NODE_PACKAGE_CACHE_TARGET),
  readOnly: false,
  kind: "cache",
  key: NODE_PACKAGE_CACHE_KEY,
} as const;

/**
 * Loaded into every Node process through NODE_OPTIONS. Only npm/npx and
 * Lando-installed pnpm act on it: each writer gets its own directory, keyed by
 * its effective uid and its user-namespace map, because managers create cache
 * entries owned by the writer and no other uid can add to them. A writer whose
 * directory is not writable keeps the manager's default cache. The source is a
 * build-step argument, so it is part of the image build key.
 */
const PRELOAD_BODY = String.raw`(() => {
  try {
    const script = process.argv[1];
    if (typeof script !== "string" || script === "") return;
    const fs = require("node:fs");
    const path = require("node:path");
    const entry = fs.realpathSync(script);
    const npm = /\/node_modules\/npm\/bin\/np[mx]-cli\.js$/.test(entry);
    const pnpm = entry.startsWith(PNPM) ? /^(\d+)\./.exec(entry.slice(PNPM.length)) : null;
    if (!npm && pnpm === null) return;
    const env = process.env;
    const uid = process.geteuid();
    const managed = (value) => typeof value === "string" && value.startsWith(ROOT + "/");
    // The root is world-writable, so a path is usable only when every directory
    // below the root is a real directory this uid owns: nobody else can then
    // swap or plant cache entries in it.
    const usable = (target, dir) => {
      try {
        if (!managed(dir) || path.resolve(target) !== target) return false;
        const create = dir.startsWith(writer + "/");
        let at = ROOT;
        for (const part of target.slice(ROOT.length + 1).split("/")) {
          at += "/" + part;
          // Check the parent before creating anything below it.
          let stat = fs.lstatSync(at, { throwIfNoEntry: false });
          if (!stat && !create && at === target && target !== dir) return true;
          if (!stat && create) {
            try {
              fs.mkdirSync(at, 0o700);
            } catch (error) {
              if (error.code !== "EEXIST") throw error;
            }
            stat = fs.lstatSync(at);
          }
          if (!stat?.isDirectory() || stat.uid !== uid) return false;
          if ((stat.mode & 0o300) !== 0o300 || (stat.mode & 0o022) !== 0) return false;
          fs.accessSync(at, fs.constants.W_OK | fs.constants.X_OK);
        }
        return true;
      } catch {
        return false;
      }
    };
    let map = "";
    try {
      map = fs.readFileSync("/proc/self/uid_map", "utf8").trim().split(/\s+/).join(" ");
    } catch {}
    const digest = require("node:crypto").createHash("sha256").update(map).digest("hex").slice(0, 12);
    const writer = ROOT + "/" + uid + "-" + digest;
    // Managers read these variables case-insensitively. Never touch an author's
    // value; re-point or drop one Lando set for another writer.
    const point = (manager, name, target) => {
      let authored = false;
      for (const key of Object.keys(env)) {
        if (key.toLowerCase() !== name) continue;
        if (managed(env[key])) delete env[key];
        else authored = true;
      }
      if (authored || target === undefined) return;
      const dir = npm ? target : target.replace(/\/v\d+$/, "");
      if (usable(target, dir)) {
        env[name] = dir;
        return;
      }
      process.stderr.write("lando: " + manager + " cannot use the shared package cache at " + target + "; using the default cache.\n");
    };
    if (npm) {
      point("npm", "npm_config_cache", writer + "/npm");
      point("npm", "npm_config_store_dir");
      point("npm", "pnpm_config_store_dir");
      return;
    }
    // pnpm refuses a store other than the one node_modules records.
    const pinned = () => {
      const args = process.argv.slice(2);
      let dir = process.cwd();
      for (let index = 0; index < args.length; index += 1) {
        const arg = args[index];
        if (arg === "--") break;
        if ((arg === "-C" || arg === "--dir") && index + 1 < args.length) {
          dir = path.resolve(dir, args[index + 1]);
          break;
        }
        if (arg.startsWith("--dir=")) {
          dir = path.resolve(dir, arg.slice("--dir=".length));
          break;
        }
      }
      for (;;) {
        let text;
        try {
          text = fs.readFileSync(path.join(dir, "node_modules", ".modules.yaml"), "utf8");
        } catch {}
        if (text !== undefined) {
          // pnpm 10 writes this file as YAML and pnpm 11 as JSON.
          const match = /^\s*["']?storeDir["']?\s*:\s*["']?([^"'\r\n]*?)["']?\s*,?\s*$/m.exec(text);
          return match?.[1] || undefined;
        }
        const parent = path.dirname(dir);
        if (parent === dir) return undefined;
        dir = parent;
      }
    };
    // Keep a pinned Lando store; leave any other pin to pnpm's own default.
    const store = pinned();
    let target;
    if (store === undefined) {
      // pnpm would create the version directory as 0775 under umask 002.
      const suffix = { 9: "/v3", 10: "/v10", 11: "/v11" }[pnpm[1]] ?? "";
      target = writer + "/pnpm" + suffix;
    } else if (managed(store)) target = store;
    point("pnpm", Number(pnpm[1]) >= 11 ? "pnpm_config_store_dir" : "npm_config_store_dir", target);
  } catch {
    // The cache must never stop a Node process from starting.
  }
})();
`;

/** The preload for a cache root and the directory Lando installs pnpm releases under. */
export const nodePackageCachePreloadSource = (root: string, pnpmRoot: string): string =>
  [
    '"use strict";',
    `const ROOT = ${JSON.stringify(root)};`,
    `const PNPM = ${JSON.stringify(pnpmRoot)};`,
    PRELOAD_BODY,
  ].join("\n");

export const NODE_PACKAGE_CACHE_PRELOAD_SOURCE = nodePackageCachePreloadSource(
  NODE_PACKAGE_CACHE_TARGET,
  `${PACKAGE_MANAGER_INSTALL_ROOT}/pnpm/`,
);

const nodePackageCacheBuildStep: ServiceBuildStepIntent = {
  id: NODE_PACKAGE_CACHE_STEP_ID,
  phase: "build",
  user: "root",
  command: [
    "sh",
    "-ec",
    `install -d -o 0 -g 0 -m 1777 ${NODE_PACKAGE_CACHE_TARGET}; mkdir -p ${PRELOAD_DIR}; printf "%s" "$1" > ${NODE_PACKAGE_CACHE_PRELOAD}; chmod 0644 ${NODE_PACKAGE_CACHE_PRELOAD}`,
    "install-preload",
    NODE_PACKAGE_CACHE_PRELOAD_SOURCE,
  ],
};

const PRELOAD_OPTION = `--require=${NODE_PACKAGE_CACHE_PRELOAD}`;

/** NODE_OPTIONS that loads the cache preload ahead of whatever the author set. */
export const withNodePackageCachePreload = (authored: EnvironmentValue | undefined): EnvironmentValue => {
  if (authored === undefined || authored === "") return PRELOAD_OPTION;
  const prefix = `${PRELOAD_OPTION} `;
  if (typeof authored === "string") return `${prefix}${authored}`;
  switch (authored._tag) {
    case "SecretRef":
      return { _tag: "BoundText", parts: [prefix, { reference: authored.reference, encoding: "raw" }] };
    case "BoundText":
      return { _tag: "BoundText", parts: [prefix, ...authored.parts] };
    case "RouteText":
      return { _tag: "RouteText", parts: [prefix, ...authored.parts] };
  }
};

export const nodePackageCacheFeature: ServiceFeatureDefinition = {
  id: NODE_PACKAGE_CACHE_FEATURE_ID,
  schema: Schema.Unknown,
  // After lando.env (700) applies the author's environment, so NODE_OPTIONS can keep it.
  priority: 750,
  apply: serviceFeatureApply(
    NODE_PACKAGE_CACHE_FEATURE_ID,
    "service-lando.node-package-cache failed to apply",
    (ctx) => {
      const { store, target, readOnly } = NODE_PACKAGE_CACHE;
      ctx.addStorage({ store, target, readOnly }, { owner: "each-writer" });
      ctx.addEnv("NODE_OPTIONS", withNodePackageCachePreload(ctx.normalizedConfig.environment?.NODE_OPTIONS));
      ctx.addBuildStep(nodePackageCacheBuildStep);
    },
  ),
};
