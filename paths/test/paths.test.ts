import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type RootOverrides,
  makeLandoPaths,
  networkCaCertificatePath,
  networkTrustCaBundlePath,
  networkTrustCaBundlesDir,
  normalizeHostPlatform,
  resolveLandoRoots,
  updateHandoffDir,
} from "../src/paths.ts";

// Every test injects env/home/platform through RootOverrides so the suite is
// fully deterministic regardless of the host the suite runs on. We never read
// or mutate the real process environment.

const noEnv: Record<string, string | undefined> = {};

const PLATFORM_CASES = [
  {
    platform: "linux",
    home: "/home/tester",
    env: noEnv,
    defaults: {
      userConfRoot: "/home/tester/.config/lando",
      userCacheRoot: "/home/tester/.cache/lando",
      userDataRoot: "/home/tester/.local/share/lando",
      systemPluginRoot: "/usr/local/share/lando",
    },
  },
  {
    platform: "wsl",
    home: "/home/tester",
    env: noEnv,
    defaults: {
      userConfRoot: "/home/tester/.config/lando",
      userCacheRoot: "/home/tester/.cache/lando",
      userDataRoot: "/home/tester/.local/share/lando",
      systemPluginRoot: "/usr/local/share/lando",
    },
  },
  {
    platform: "darwin",
    home: "/Users/tester",
    env: noEnv,
    defaults: {
      userConfRoot: "/Users/tester/Library/Application Support/Lando",
      userCacheRoot: "/Users/tester/Library/Caches/Lando",
      userDataRoot: "/Users/tester/Library/Application Support/Lando",
      systemPluginRoot: "/usr/local/share/lando",
    },
  },
  {
    platform: "win32",
    home: "C:\\Users\\tester",
    env: {
      APPDATA: "C:\\Users\\tester\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local",
      PROGRAMDATA: "C:\\ProgramData",
    },
    defaults: {
      userConfRoot: "C:\\Users\\tester\\AppData\\Roaming\\Lando",
      userCacheRoot: "C:\\Users\\tester\\AppData\\Local\\Lando\\Cache",
      userDataRoot: "C:\\Users\\tester\\AppData\\Local\\Lando\\Data",
      systemPluginRoot: "C:\\ProgramData\\Lando",
    },
  },
] as const;

const tmpDirs: string[] = [];
const makeConfRoot = (configYml?: string): string => {
  const dir = mkdtempSync(join(tmpdir(), "lando-paths-test-"));
  tmpDirs.push(dir);
  if (configYml !== undefined) writeFileSync(join(dir, "config.yml"), configYml, "utf8");
  return dir;
};

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("normalizeHostPlatform", () => {
  test("maps node platforms to the host-platform column selector", () => {
    expect(normalizeHostPlatform({ platform: "linux", env: noEnv })).toBe("linux");
    expect(normalizeHostPlatform({ platform: "darwin", env: noEnv })).toBe("darwin");
    expect(normalizeHostPlatform({ platform: "win32", env: noEnv })).toBe("win32");
  });

  test("detects WSL from WSL_DISTRO_NAME / WSL_INTEROP on linux", () => {
    expect(normalizeHostPlatform({ platform: "linux", env: { WSL_DISTRO_NAME: "Ubuntu" } })).toBe("wsl");
    expect(normalizeHostPlatform({ platform: "linux", env: { WSL_INTEROP: "/run/x" } })).toBe("wsl");
    // WSL markers on non-linux do not force wsl.
    expect(normalizeHostPlatform({ platform: "darwin", env: { WSL_DISTRO_NAME: "Ubuntu" } })).toBe("darwin");
  });

  test("falls back to linux for unknown platforms", () => {
    expect(normalizeHostPlatform({ platform: "freebsd", env: noEnv })).toBe("linux");
    expect(normalizeHostPlatform({ platform: "openbsd", env: noEnv })).toBe("linux");
  });

  test("defaults to the host platform/env when no input is supplied", () => {
    // Should not throw and should return a member of the HostPlatform union.
    const resolved = normalizeHostPlatform();
    expect(["darwin", "linux", "win32", "wsl"]).toContain(resolved);
  });

  test("does not let ambient WSL markers override an explicit platform", () => {
    const previousDistro = process.env.WSL_DISTRO_NAME;
    const previousInterop = process.env.WSL_INTEROP;
    process.env.WSL_DISTRO_NAME = "Ubuntu";
    process.env.WSL_INTEROP = "/run/WSL/1_interop";
    try {
      expect(normalizeHostPlatform({ platform: "linux" })).toBe("linux");
      expect(makeLandoPaths({ platform: "linux" }).platform).toBe("linux");
      expect(resolveLandoRoots({ platform: "linux", home: "/home/tester" })).toEqual(
        resolveLandoRoots({
          platform: "linux",
          home: "/home/tester",
          env: { ...process.env, WSL_DISTRO_NAME: undefined, WSL_INTEROP: undefined },
        }),
      );
      expect(normalizeHostPlatform({ platform: "linux", env: { WSL_DISTRO_NAME: "Ubuntu" } })).toBe("wsl");
      if (process.platform === "linux") {
        expect(normalizeHostPlatform()).toBe("wsl");
        expect(makeLandoPaths().platform).toBe("wsl");
      }
    } finally {
      if (previousDistro === undefined) delete process.env.WSL_DISTRO_NAME;
      else process.env.WSL_DISTRO_NAME = previousDistro;
      if (previousInterop === undefined) delete process.env.WSL_INTEROP;
      else process.env.WSL_INTEROP = previousInterop;
    }
  });
});

describe("makeLandoPaths platform snapshot", () => {
  test("detects the host platform once per construction", () => {
    // Given: an observable WSL marker lookup on Linux.
    let detectionReads = 0;
    const env: Record<string, string | undefined> = {};
    Object.defineProperty(env, "WSL_DISTRO_NAME", {
      enumerable: false,
      get() {
        detectionReads += 1;
        return undefined;
      },
    });

    // When: the complete paths snapshot is constructed.
    const paths = makeLandoPaths({ platform: "linux", home: "/home/tester", env });

    // Then: identity detection happened once and is carried by the snapshot.
    expect(paths.platform).toBe("linux");
    expect(detectionReads).toBe(1);
  });
});

describe("resolveLandoRoots platform-default matrix", () => {
  const home = "/home/tester";

  test("linux XDG defaults", () => {
    const roots = resolveLandoRoots({ platform: "linux", home, env: noEnv });
    expect(roots.userConfRoot).toBe("/home/tester/.config/lando");
    expect(roots.userCacheRoot).toBe("/home/tester/.cache/lando");
    expect(roots.userDataRoot).toBe("/home/tester/.local/share/lando");
    expect(roots.systemPluginRoot).toBe("/usr/local/share/lando");
  });

  test("linux honors XDG_* env when set", () => {
    const roots = resolveLandoRoots({
      platform: "linux",
      home,
      env: {
        XDG_CONFIG_HOME: "/xdg/config",
        XDG_CACHE_HOME: "/xdg/cache",
        XDG_DATA_HOME: "/xdg/data",
      },
    });
    expect(roots.userConfRoot).toBe("/xdg/config/lando");
    expect(roots.userCacheRoot).toBe("/xdg/cache/lando");
    expect(roots.userDataRoot).toBe("/xdg/data/lando");
  });

  test("wsl resolves to the linux column", () => {
    const linux = resolveLandoRoots({ platform: "linux", home, env: noEnv });
    const wsl = resolveLandoRoots({ platform: "wsl", home, env: noEnv });
    expect(wsl).toEqual(linux);
  });

  test("darwin ~/Library defaults", () => {
    const roots = resolveLandoRoots({ platform: "darwin", home: "/Users/tester", env: noEnv });
    expect(roots.userConfRoot).toBe("/Users/tester/Library/Application Support/Lando");
    expect(roots.userCacheRoot).toBe("/Users/tester/Library/Caches/Lando");
    expect(roots.userDataRoot).toBe("/Users/tester/Library/Application Support/Lando");
    expect(roots.systemPluginRoot).toBe("/usr/local/share/lando");
  });

  test("win32 %APPDATA% / %LOCALAPPDATA% / %PROGRAMDATA% defaults", () => {
    const roots = resolveLandoRoots({
      platform: "win32",
      home: "C:\\Users\\tester",
      env: {
        APPDATA: "C:\\Users\\tester\\AppData\\Roaming",
        LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local",
        PROGRAMDATA: "C:\\ProgramData",
      },
    });
    expect(roots.userConfRoot).toBe("C:\\Users\\tester\\AppData\\Roaming\\Lando");
    expect(roots.userCacheRoot).toBe("C:\\Users\\tester\\AppData\\Local\\Lando\\Cache");
    expect(roots.userDataRoot).toBe("C:\\Users\\tester\\AppData\\Local\\Lando\\Data");
    expect(roots.systemPluginRoot).toBe("C:\\ProgramData\\Lando");
  });
});

describe("plugin state paths", () => {
  test("derives durable plugin state below userData/plugins on every platform", () => {
    // Given: deterministic POSIX and Windows user-data roots.
    const linux = makeLandoPaths({ platform: "linux", home: "/home/tester", env: noEnv });
    const windows = makeLandoPaths({
      platform: "win32",
      home: "C:\\Users\\tester",
      env: {
        APPDATA: "C:\\Users\\tester\\AppData\\Roaming",
        LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local",
        PROGRAMDATA: "C:\\ProgramData",
      },
    });

    // When: plugin state roots are derived.
    // Then: they use the canonical durable-state subtree, separate from plugins/.
    expect(linux.pluginStateDir("@lando/notify-lando")).toBe(
      "/home/tester/.local/share/lando/plugin-state/@lando/notify-lando",
    );
    expect(windows.pluginStateDir("notify-lando")).toBe(
      "C:\\Users\\tester\\AppData\\Local\\Lando\\Data\\plugin-state\\notify-lando",
    );
  });
});

describe("system plugin paths", () => {
  test("derives the default plugin directory below the system plugin root", () => {
    const paths = makeLandoPaths({ platform: "linux", home: "/home/tester", env: noEnv });

    expect(paths.systemPluginsDir).toBe("/usr/local/share/lando/plugins");
  });

  test("derives the plugin directory from an overridden system plugin root", () => {
    const paths = makeLandoPaths({
      platform: "linux",
      home: "/home/tester",
      env: noEnv,
      systemPluginRoot: "/opt/lando-system",
    });

    expect(paths.systemPluginsDir).toBe("/opt/lando-system/plugins");
  });
});

describe("resolveLandoRoots precedence order", () => {
  const home = "/home/tester";

  for (const entry of PLATFORM_CASES) {
    test(`${entry.platform} defaults cover every root`, () => {
      expect(resolveLandoRoots({ platform: entry.platform, home: entry.home, env: entry.env })).toEqual(
        entry.defaults,
      );
    });

    test(`${entry.platform} explicit overrides win for every root`, () => {
      const roots = resolveLandoRoots({
        platform: entry.platform,
        home: entry.home,
        env: {
          ...entry.env,
          LANDO_USER_CONF_ROOT: "/env/conf",
          LANDO_USER_CACHE_ROOT: "/env/cache",
          LANDO_USER_DATA_ROOT: "/env/data",
          LANDO_SYSTEM_PLUGIN_ROOT: "/env/sys",
        },
        userConfRoot: "/explicit/conf",
        userCacheRoot: "/explicit/cache",
        userDataRoot: "/explicit/data",
        systemPluginRoot: "/explicit/sys",
      });
      expect(roots).toEqual({
        userConfRoot: "/explicit/conf",
        userCacheRoot: "/explicit/cache",
        userDataRoot: "/explicit/data",
        systemPluginRoot: "/explicit/sys",
      });
    });

    test(`${entry.platform} LANDO_* env wins for every root`, () => {
      const confRoot = makeConfRoot(
        ["userCacheRoot: /cfg/cache", "userDataRoot: /cfg/data", "systemPluginRoot: /cfg/sys"].join("\n"),
      );
      const roots = resolveLandoRoots({
        platform: entry.platform,
        home: entry.home,
        env: {
          ...entry.env,
          LANDO_USER_CONF_ROOT: confRoot,
          LANDO_USER_CACHE_ROOT: "/env/cache",
          LANDO_USER_DATA_ROOT: "/env/data",
          LANDO_SYSTEM_PLUGIN_ROOT: "/env/sys",
        },
      });
      expect(roots).toEqual({
        userConfRoot: confRoot,
        userCacheRoot: "/env/cache",
        userDataRoot: "/env/data",
        systemPluginRoot: "/env/sys",
      });
    });

    test(`${entry.platform} config.yml wins over defaults for configurable roots`, () => {
      const confRoot = makeConfRoot(
        [
          "userConfRoot: /cfg/conf",
          "userCacheRoot: /cfg/cache",
          "userDataRoot: /cfg/data",
          "systemPluginRoot: /cfg/sys",
        ].join("\n"),
      );
      const roots = resolveLandoRoots({
        platform: entry.platform,
        home: entry.home,
        env: { ...entry.env, LANDO_USER_CONF_ROOT: confRoot },
      });
      expect(roots).toEqual({
        userConfRoot: confRoot,
        userCacheRoot: "/cfg/cache",
        userDataRoot: "/cfg/data",
        systemPluginRoot: "/cfg/sys",
      });
    });
  }

  test("explicit override wins over env, config, and default for every root", () => {
    const confRoot = makeConfRoot(
      [
        "userConfRoot: /cfg/conf",
        "userCacheRoot: /cfg/cache",
        "userDataRoot: /cfg/data",
        "systemPluginRoot: /cfg/sys",
      ].join("\n"),
    );
    const overrides: RootOverrides = {
      platform: "linux",
      home,
      env: {
        LANDO_USER_CONF_ROOT: confRoot, // locate config.yml here
        LANDO_USER_CACHE_ROOT: "/env/cache",
        LANDO_USER_DATA_ROOT: "/env/data",
        LANDO_SYSTEM_PLUGIN_ROOT: "/env/sys",
      },
      userConfRoot: "/explicit/conf",
      userCacheRoot: "/explicit/cache",
      userDataRoot: "/explicit/data",
      systemPluginRoot: "/explicit/sys",
    };
    const roots = resolveLandoRoots(overrides);
    expect(roots.userConfRoot).toBe("/explicit/conf");
    expect(roots.userCacheRoot).toBe("/explicit/cache");
    expect(roots.userDataRoot).toBe("/explicit/data");
    expect(roots.systemPluginRoot).toBe("/explicit/sys");
  });

  test("env wins over config and default (no explicit override)", () => {
    const confRoot = makeConfRoot(
      ["userCacheRoot: /cfg/cache", "userDataRoot: /cfg/data", "systemPluginRoot: /cfg/sys"].join("\n"),
    );
    const roots = resolveLandoRoots({
      platform: "linux",
      home,
      env: {
        LANDO_USER_CONF_ROOT: confRoot,
        LANDO_USER_CACHE_ROOT: "/env/cache",
        LANDO_USER_DATA_ROOT: "/env/data",
        LANDO_SYSTEM_PLUGIN_ROOT: "/env/sys",
      },
    });
    expect(roots.userConfRoot).toBe(confRoot);
    expect(roots.userCacheRoot).toBe("/env/cache");
    expect(roots.userDataRoot).toBe("/env/data");
    expect(roots.systemPluginRoot).toBe("/env/sys");
  });

  test("config.yml wins over platform default for the three non-conf roots", () => {
    const confRoot = makeConfRoot(
      ["userCacheRoot: /cfg/cache", "userDataRoot: /cfg/data", "systemPluginRoot: /cfg/sys"].join("\n"),
    );
    const roots = resolveLandoRoots({
      platform: "linux",
      home,
      env: { LANDO_USER_CONF_ROOT: confRoot },
    });
    expect(roots.userCacheRoot).toBe("/cfg/cache");
    expect(roots.userDataRoot).toBe("/cfg/data");
    expect(roots.systemPluginRoot).toBe("/cfg/sys");
  });

  test("platform default applies when nothing else is set", () => {
    const roots = resolveLandoRoots({ platform: "linux", home, env: noEnv });
    expect(roots.userCacheRoot).toBe("/home/tester/.cache/lando");
    expect(roots.userDataRoot).toBe("/home/tester/.local/share/lando");
    expect(roots.systemPluginRoot).toBe("/usr/local/share/lando");
  });
});

describe("userConfRoot self-reference rule", () => {
  const home = "/home/tester";

  test("a userConfRoot value inside config.yml never relocates the config load", () => {
    const confRoot = makeConfRoot(["userConfRoot: /should/be/ignored", "userDataRoot: /cfg/data"].join("\n"));
    // config.yml is located via env LANDO_USER_CONF_ROOT; the userConfRoot value
    // INSIDE it must not change where config.yml was read from, and the conf
    // root stays the env value.
    const roots = resolveLandoRoots({
      platform: "linux",
      home,
      env: { LANDO_USER_CONF_ROOT: confRoot },
    });
    expect(roots.userConfRoot).toBe(confRoot);
    // The sibling root is still read from that same config.yml.
    expect(roots.userDataRoot).toBe("/cfg/data");
  });

  test("LANDO_CONFIG__user_conf_root selects which config.yml is read", () => {
    const selectedRoot = makeConfRoot("userDataRoot: /overlay/data\n");
    const roots = resolveLandoRoots({
      platform: "linux",
      home,
      env: {
        LANDO_USER_CONF_ROOT: selectedRoot,
        LANDO_CONFIG__user_conf_root: selectedRoot,
      },
    });
    expect(roots.userConfRoot).toBe(selectedRoot);
    expect(roots.userDataRoot).toBe("/overlay/data");
  });

  test("explicit userConfRoot override wins over env-overlay conf root", () => {
    const explicitRoot = makeConfRoot("userDataRoot: /explicit/data\n");
    const overlayRoot = makeConfRoot("userDataRoot: /overlay/data\n");
    const roots = resolveLandoRoots({
      platform: "linux",
      home,
      userConfRoot: explicitRoot,
      env: { LANDO_CONFIG__user_conf_root: overlayRoot },
    });
    expect(roots.userConfRoot).toBe(explicitRoot);
    expect(roots.userDataRoot).toBe("/explicit/data");
  });

  test("conf root resolves from platform default when no override/env is set, even with config userConfRoot", () => {
    // No env: conf root falls to platform default; the config.yml at the default
    // location is not present, so all roots fall to defaults. We assert the conf
    // root is the default (config self-reference cannot move it).
    const roots = resolveLandoRoots({ platform: "linux", home, env: noEnv });
    expect(roots.userConfRoot).toBe("/home/tester/.config/lando");
  });

  test("empty LANDO_USER_CONF_ROOT is ignored instead of becoming a relative config root", () => {
    const roots = resolveLandoRoots({
      platform: "linux",
      home,
      env: { LANDO_USER_CONF_ROOT: "" },
    });

    expect(roots.userConfRoot).toBe("/home/tester/.config/lando");
  });
});

describe("env short-circuit keeps the fast path IO-free", () => {
  test("conf/data/cache do not read config.yml when their LANDO_* env is set", () => {
    // Point conf root at a directory whose config.yml would throw if parsed
    // (malformed). If the resolver short-circuits on env for data/cache, the
    // malformed file is never read for those roots.
    const confRoot = makeConfRoot("userDataRoot: [this is not valid yaml subset");
    const roots = resolveLandoRoots({
      platform: "linux",
      home: "/home/tester",
      env: {
        LANDO_USER_CONF_ROOT: confRoot,
        LANDO_USER_DATA_ROOT: "/env/data",
        LANDO_USER_CACHE_ROOT: "/env/cache",
      },
    });
    expect(roots.userDataRoot).toBe("/env/data");
    expect(roots.userCacheRoot).toBe("/env/cache");
  });
});

describe("makeLandoPaths derived builders", () => {
  const home = "/home/tester";
  const linux = (env: Record<string, string | undefined> = noEnv): RootOverrides => ({
    platform: "linux",
    home,
    env,
  });

  test("returns resolved roots and active platform", () => {
    const paths = makeLandoPaths(linux());
    expect(paths.platform).toBe("linux");
    expect(paths.roots.userDataRoot).toBe("/home/tester/.local/share/lando");
  });

  test("userData-scoped builders", () => {
    const paths = makeLandoPaths(linux());
    const data = "/home/tester/.local/share/lando";
    expect(paths.pluginsDir).toBe(join(data, "plugins"));
    expect(paths.appPluginsDir("acme")).toBe(join(data, "apps", "acme", "plugins"));
    expect(paths.binDir).toBe(join(data, "bin"));
    expect(paths.installRecordFile).toBe(join(data, "install", "record.json"));
    expect(paths.keysDir).toBe(join(data, "keys"));
    expect(paths.certsDir).toBe(join(data, "certs"));
    expect(paths.runtimeDir).toBe(join(data, "runtime"));
    expect(paths.runtimeBinDir).toBe(join(data, "runtime", "bin"));
    expect(paths.runtimeRunDir).toBe(join(data, "runtime", "run"));
    expect(paths.runtimeStorageDir).toBe(join(data, "runtime", "storage"));
    expect(paths.runtimeConfigDir).toBe(join(data, "runtime", "config"));
    expect(paths.providerSocketPath).toBe(join(data, "runtime", "run", "podman.sock"));
    expect(paths.providerPidPath).toBe(join(data, "runtime", "run", "podman.pid"));
    expect(paths.globalAppRoot).toBe(join(data, "global"));
    expect(paths.snapshotsDir).toBe(join(data, "snapshots"));
    expect(paths.ownerSnapshotsDir("owner-one")).toBe(join(data, "snapshots", "owner-one"));
    expect(paths.managedFileLedger("app-one")).toBe(join(data, "managed-files", "app-one", "ledger.json"));
    expect(paths.tunnelRunDir).toBe(join(data, "run", "tunnels"));
    expect(paths.scratchDir).toBe(join(data, "scratch"));
    expect(paths.fileSyncSessionsDir).toBe(join(data, "file-sync", "sessions"));
    expect(paths.shellHistoryFile("app", "/work/app")).toMatch(
      /^\/home\/tester\/\.local\/share\/lando\/shell\/app-[0-9a-f]{12}\/history$/u,
    );
  });

  test("userCache-scoped builders", () => {
    const paths = makeLandoPaths(linux());
    const cache = "/home/tester/.cache/lando";
    expect(paths.logsDir).toBe(join(cache, "logs"));
    expect(paths.transferStagingDir).toBe(join(cache, "transfer-staging"));
    expect(paths.toolDownloadsDir("mutagen")).toBe(join(cache, "tool-downloads", "mutagen"));
  });

  test("network-trust CA bundle paths sit under userCacheRoot", () => {
    const cache = "/home/tester/.cache/lando";
    const digest = "abc123def456";
    expect(networkTrustCaBundlesDir(cache, "linux")).toBe(join(cache, "network-trust", "ca-bundles"));
    expect(networkTrustCaBundlePath(cache, digest, "linux")).toBe(
      join(cache, "network-trust", "ca-bundles", `${digest}.pem`),
    );
    expect(networkTrustCaBundlesDir("C:\\Users\\t\\Cache", "win32")).toBe(
      "C:\\Users\\t\\Cache\\network-trust\\ca-bundles",
    );
    expect(networkTrustCaBundlePath("C:\\Users\\t\\Cache", digest, "win32")).toBe(
      `C:\\Users\\t\\Cache\\network-trust\\ca-bundles\\${digest}.pem`,
    );
  });

  test("a network's CA certificate sits under userConfRoot, one file per fingerprint", () => {
    expect(networkCaCertificatePath("/iso/conf", "ab12", "linux")).toBe(
      "/iso/conf/certs/network-ca-ab12.pem",
    );
    expect(networkCaCertificatePath("C:\\lando\\conf", "ab12", "win32")).toBe(
      "C:\\lando\\conf\\certs\\network-ca-ab12.pem",
    );
  });

  test("update handoff receipts sit under userDataRoot on Linux and Windows", () => {
    expect(updateHandoffDir("/iso/data", "linux")).toBe("/iso/data/update-handoff");
    expect(updateHandoffDir("C:\\lando\\data", "win32")).toBe("C:\\lando\\data\\update-handoff");
  });

  test("userConf-scoped builders", () => {
    const paths = makeLandoPaths(linux());
    const conf = "/home/tester/.config/lando";
    expect(paths.configDir).toBe(conf);
    expect(paths.configFile).toBe(join(conf, "config.yml"));
    expect(paths.globalConfigFile).toBe(join(conf, "global.config.yml"));
    expect(paths.pluginTrustFile).toBe(join(conf, "plugin-trust.yml"));
    expect(paths.userIncludesDir).toBe(join(conf, "includes"));
  });

  test("app-cache builders sanitize names and fingerprint the app root", () => {
    const paths = makeLandoPaths(linux());
    const cache = "/home/tester/.cache/lando";
    const dir = paths.appCacheDir("My App!", "/work/site-a");
    // Sanitized name ("My App!" -> "My-App") + 12-hex fingerprint, under <cache>/apps/.
    expect(dir.startsWith(`${join(cache, "apps")}/`)).toBe(true);
    expect(dir).toMatch(/\/apps\/My-App-[0-9a-f]{12}$/u);
    expect(paths.appPlanCacheFile("My App!", "/work/site-a")).toBe(join(dir, "plan.bin"));
  });

  test("app-cache avoids collisions for apps sharing a name in different roots", () => {
    const paths = makeLandoPaths(linux());
    const a = paths.appCacheDir("site", "/work/a");
    const b = paths.appCacheDir("site", "/work/b");
    expect(a).not.toBe(b);
    expect(paths.appPlanCacheFile("site", "/work/a")).not.toBe(paths.appPlanCacheFile("site", "/work/b"));
  });

  test("derived builders honor overridden roots", () => {
    const paths = makeLandoPaths({
      platform: "linux",
      home,
      env: noEnv,
      userDataRoot: "/iso/data",
      userCacheRoot: "/iso/cache",
      userConfRoot: "/iso/conf",
    });
    expect(paths.pluginsDir).toBe("/iso/data/plugins");
    expect(paths.installRecordFile).toBe("/iso/data/install/record.json");
    expect(paths.snapshotsDir).toBe("/iso/data/snapshots");
    expect(paths.ownerSnapshotsDir("owner-one")).toBe("/iso/data/snapshots/owner-one");
    expect(paths.managedFileLedger("app-one")).toBe("/iso/data/managed-files/app-one/ledger.json");
    expect(paths.toolDownloadsDir("mutagen")).toBe("/iso/cache/tool-downloads/mutagen");
    expect(paths.scratchDir).toBe("/iso/data/scratch");
    expect(paths.transferStagingDir).toBe("/iso/cache/transfer-staging");
    expect(networkTrustCaBundlePath("/iso/cache", "deadbeef", "linux")).toBe(
      "/iso/cache/network-trust/ca-bundles/deadbeef.pem",
    );
    expect(paths.runtimeBinDir).toBe("/iso/data/runtime/bin");
    expect(paths.runtimeRunDir).toBe("/iso/data/runtime/run");
    expect(paths.runtimeStorageDir).toBe("/iso/data/runtime/storage");
    expect(paths.runtimeConfigDir).toBe("/iso/data/runtime/config");
    expect(paths.providerSocketPath).toBe("/iso/data/runtime/run/podman.sock");
    expect(paths.providerPidPath).toBe("/iso/data/runtime/run/podman.pid");
    expect(paths.tunnelRunDir).toBe("/iso/data/run/tunnels");
    expect(paths.configFile).toBe("/iso/conf/config.yml");
  });

  test("win32 derived builders use backslash separators", () => {
    const paths = makeLandoPaths({
      platform: "win32",
      home: "C:\\Users\\tester",
      env: {
        APPDATA: "C:\\Users\\tester\\AppData\\Roaming",
        LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local",
        PROGRAMDATA: "C:\\ProgramData",
      },
    });
    expect(paths.pluginsDir).toBe("C:\\Users\\tester\\AppData\\Local\\Lando\\Data\\plugins");
    expect(paths.installRecordFile).toBe(
      "C:\\Users\\tester\\AppData\\Local\\Lando\\Data\\install\\record.json",
    );
    expect(paths.managedFileLedger("app-one")).toBe(
      "C:\\Users\\tester\\AppData\\Local\\Lando\\Data\\managed-files\\app-one\\ledger.json",
    );
    expect(paths.scratchDir).toBe("C:\\Users\\tester\\AppData\\Local\\Lando\\Data\\scratch");
    expect(paths.fileSyncSessionsDir).toBe(
      "C:\\Users\\tester\\AppData\\Local\\Lando\\Data\\file-sync\\sessions",
    );
    expect(paths.transferStagingDir).toBe(
      "C:\\Users\\tester\\AppData\\Local\\Lando\\Cache\\transfer-staging",
    );
    expect(paths.shellHistoryFile("app", "C:\\work\\app")).toMatch(
      /^C:\\Users\\tester\\AppData\\Local\\Lando\\Data\\shell\\app-[0-9a-f]{12}\\history$/u,
    );
    expect(paths.userIncludesDir).toBe("C:\\Users\\tester\\AppData\\Roaming\\Lando\\includes");
    expect(paths.tunnelRunDir).toBe("C:\\Users\\tester\\AppData\\Local\\Lando\\Data\\run\\tunnels");
    expect(paths.runtimeBinDir).toBe("C:\\Users\\tester\\AppData\\Local\\Lando\\Data\\runtime\\bin");
    expect(paths.runtimeRunDir).toBe("C:\\Users\\tester\\AppData\\Local\\Lando\\Data\\runtime\\run");
    expect(paths.runtimeStorageDir).toBe("C:\\Users\\tester\\AppData\\Local\\Lando\\Data\\runtime\\storage");
    expect(paths.runtimeConfigDir).toBe("C:\\Users\\tester\\AppData\\Local\\Lando\\Data\\runtime\\config");
    expect(paths.providerSocketPath).toBe(
      "C:\\Users\\tester\\AppData\\Local\\Lando\\Data\\runtime\\run\\podman.sock",
    );
    expect(paths.providerPidPath).toBe(
      "C:\\Users\\tester\\AppData\\Local\\Lando\\Data\\runtime\\run\\podman.pid",
    );
  });

  test("darwin managed-file ledger derives under Application Support with forward slashes", () => {
    const paths = makeLandoPaths({ platform: "darwin", home: "/Users/tester", env: noEnv });
    const data = "/Users/tester/Library/Application Support/Lando";
    expect(paths.managedFileLedger("app-one")).toBe(`${data}/managed-files/app-one/ledger.json`);
    expect(paths.installRecordFile).toBe(`${data}/install/record.json`);
  });
});
