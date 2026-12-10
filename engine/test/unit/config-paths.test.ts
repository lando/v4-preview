import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InvalidConfigFile, InvalidConfigRoot, RejectedEnvRoot } from "@lando/paths/config-sources";
import { PluginRegistry } from "@lando/sdk/services";
import { Effect, Result } from "effect";

import {
  managedFileLedger,
  managedFilesRoot,
  resolveUserConfRoot,
  resolveUserDataRoot,
} from "../../src/config/roots.ts";
import { layerWith } from "../../src/plugins/registry.ts";

const ENV_KEYS = [
  "HOME",
  "LANDO_USER_CONF_ROOT",
  "LANDO_USER_DATA_ROOT",
  "LANDO_CONFIG__user_conf_root",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
] as const;

const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

const setEnv = (env: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>) => {
  for (const key of ENV_KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) process.env[key] = value;
  }
};

afterEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value !== undefined) process.env[key] = value;
  }
});

describe("config root resolution", () => {
  test("LANDO_USER_DATA_ROOT wins over XDG_DATA_HOME and HOME", () => {
    setEnv({ HOME: "/home/test", XDG_DATA_HOME: "/xdg/data", LANDO_USER_DATA_ROOT: "/lando/data" });

    expect(resolveUserDataRoot()).toBe("/lando/data");
  });

  test("XDG_DATA_HOME feeds the default user data root", () => {
    setEnv({ HOME: "/home/test", XDG_DATA_HOME: "/xdg/data" });

    expect(resolveUserDataRoot()).toBe("/xdg/data/lando");
  });

  test("HOME feeds the fallback user data root", () => {
    setEnv({ HOME: "/home/test" });

    expect(resolveUserDataRoot()).toBe("/home/test/.local/share/lando");
  });

  test("empty XDG_DATA_HOME is treated as unset and falls back to HOME", () => {
    setEnv({ HOME: "/home/test", XDG_DATA_HOME: "" });

    expect(resolveUserDataRoot()).toBe("/home/test/.local/share/lando");
  });

  test("LANDO_USER_CONF_ROOT wins over XDG_CONFIG_HOME and HOME", () => {
    setEnv({ HOME: "/home/test", XDG_CONFIG_HOME: "/xdg/config", LANDO_USER_CONF_ROOT: "/lando/conf" });

    expect(resolveUserConfRoot()).toBe("/lando/conf");
  });

  test("XDG_CONFIG_HOME feeds the user config root default", () => {
    setEnv({ HOME: "/home/test", XDG_CONFIG_HOME: "/xdg/config" });

    expect(resolveUserConfRoot()).toBe("/xdg/config/lando");
  });

  test("HOME feeds the platform-conventional config root default", () => {
    setEnv({ HOME: "/home/test" });

    expect(resolveUserConfRoot()).toBe("/home/test/.config/lando");
  });

  test("missing HOME falls back to dot-relative roots", () => {
    setEnv({});

    expect(resolveUserDataRoot()).toBe("./.local/share/lando");
    expect(resolveUserConfRoot()).toBe("./.config/lando");
  });
});

describe("config.yml userDataRoot layer", () => {
  let confRoot: string;

  const writeConfig = (contents: string) => {
    writeFileSync(join(confRoot, "config.yml"), contents);
  };

  afterEach(() => {
    rmSync(confRoot, { recursive: true, force: true });
  });

  const withConfRoot = () => {
    confRoot = mkdtempSync(join(tmpdir(), "lando-conf-"));
    return confRoot;
  };

  test("config.yml userDataRoot is honored when no env override is set", () => {
    setEnv({ HOME: "/home/test", XDG_DATA_HOME: "/xdg/data", LANDO_USER_CONF_ROOT: withConfRoot() });
    writeConfig("userDataRoot: /from/config\n");

    expect(resolveUserDataRoot()).toBe("/from/config");
  });

  test("LANDO_USER_DATA_ROOT wins over config.yml without reading the file", () => {
    setEnv({
      HOME: "/home/test",
      LANDO_USER_CONF_ROOT: withConfRoot(),
      LANDO_USER_DATA_ROOT: "/from/env",
    });
    writeConfig("userDataRoot: /from/config\n");

    expect(resolveUserDataRoot()).toBe("/from/env");
  });

  test("quoted and comment-trailing config values are parsed", () => {
    setEnv({ HOME: "/home/test", LANDO_USER_CONF_ROOT: withConfRoot() });
    writeConfig('userDataRoot: "/quoted/data" # trailing comment\n');

    expect(resolveUserDataRoot()).toBe("/quoted/data");
  });

  test("a nested userDataRoot block refuses root selection", () => {
    setEnv({ HOME: "/home/test", XDG_DATA_HOME: "/xdg/data", LANDO_USER_CONF_ROOT: withConfRoot() });
    writeConfig("userDataRoot:\n  nested: value\n");

    expect(() => resolveUserDataRoot()).toThrow(InvalidConfigRoot);
  });

  test("config.yml without userDataRoot falls back to the platform default", () => {
    setEnv({ HOME: "/home/test", XDG_DATA_HOME: "/xdg/data", LANDO_USER_CONF_ROOT: withConfRoot() });
    writeConfig("defaultProviderId: lando\n");

    expect(resolveUserDataRoot()).toBe("/xdg/data/lando");
  });

  test("a scalar cannot replace a block under the same key in one file", () => {
    setEnv({ HOME: "/home/test", XDG_DATA_HOME: "/xdg/data", LANDO_USER_CONF_ROOT: withConfRoot() });
    writeConfig("userDataRoot:\n  nested: value\nuserDataRoot: /from/config\n");

    expect(() => resolveUserDataRoot()).toThrow(/line 3, column 1.*line 1, column 1/);
  });

  test("neither a duplicate root nor a platform fallback selects the data directory", () => {
    setEnv({ HOME: "/home/test", XDG_DATA_HOME: "/xdg/data", LANDO_USER_CONF_ROOT: withConfRoot() });
    writeConfig("userDataRoot: /first\nuserDataRoot: /second\n");

    expect(() => resolveUserDataRoot()).toThrow(/line 2, column 1.*line 1, column 1/);
    process.env.LANDO_USER_DATA_ROOT = "/explicit";
    expect(resolveUserDataRoot()).toBe("/explicit");
  });

  test("invalid root indentation cannot select a data directory", () => {
    setEnv({ HOME: "/home/test", XDG_DATA_HOME: "/xdg/data", LANDO_USER_CONF_ROOT: withConfRoot() });
    writeConfig("defaultProviderId: lando\n  userDataRoot: /indented\n");

    expect(() => resolveUserDataRoot()).toThrow(InvalidConfigFile);
    expect(() => resolveUserDataRoot()).toThrow(/Malformed YAML indentation at line 2, column 3/);
    process.env.LANDO_USER_DATA_ROOT = "/explicit";
    expect(resolveUserDataRoot()).toBe("/explicit");
  });

  test("a YAML null userDataRoot refuses root selection", () => {
    setEnv({ HOME: "/home/test", XDG_DATA_HOME: "/xdg/data", LANDO_USER_CONF_ROOT: withConfRoot() });
    writeConfig("userDataRoot: null\n");

    expect(() => resolveUserDataRoot()).toThrow(InvalidConfigRoot);
  });

  test("a list userDataRoot cannot select a data directory", () => {
    setEnv({ HOME: "/home/test", XDG_DATA_HOME: "/xdg/data", LANDO_USER_CONF_ROOT: withConfRoot() });
    writeConfig("userDataRoot: [unsupported]\n");

    expect(() => resolveUserDataRoot()).toThrow(InvalidConfigRoot);
    expect(() => resolveUserDataRoot()).toThrow(/Expected a non-empty path string/);
    process.env.LANDO_USER_DATA_ROOT = "/explicit";
    expect(resolveUserDataRoot()).toBe("/explicit");
  });

  test("an unterminated flow list cannot select a data directory", () => {
    setEnv({ HOME: "/home/test", XDG_DATA_HOME: "/xdg/data", LANDO_USER_CONF_ROOT: withConfRoot() });
    writeConfig("userDataRoot: [unsupported\n");

    expect(() => resolveUserDataRoot()).toThrow(InvalidConfigFile);
    expect(() => resolveUserDataRoot()).toThrow(/line 1, column 15/);
    process.env.LANDO_USER_DATA_ROOT = "/explicit";
    expect(resolveUserDataRoot()).toBe("/explicit");
  });

  test("standalone plugin discovery rejects an unreadable root through its failure channel", async () => {
    setEnv({ HOME: "/home/test", XDG_DATA_HOME: "/xdg/data", LANDO_USER_CONF_ROOT: withConfRoot() });
    writeConfig("notes:\n\tinvalid: not a root\n");

    const result = await Effect.runPromise(
      Effect.flatMap(PluginRegistry, (registry) => registry.list).pipe(
        Effect.provide(layerWith({ app: false }, [])),
        Effect.result,
      ),
    );
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toMatchObject({
        _tag: "ConfigError",
        path: join(confRoot, "config.yml"),
        remediation: expect.stringContaining("Edit"),
      });
    }
  });

  test("LANDO_CONFIG__user_conf_root redirects which config.yml is read (matches ConfigService)", () => {
    setEnv({
      HOME: "/home/test",
      XDG_DATA_HOME: "/xdg/data",
      LANDO_CONFIG__user_conf_root: withConfRoot(),
    });
    writeConfig("userDataRoot: /from/overlay/config\n");

    expect(resolveUserDataRoot()).toBe("/from/overlay/config");
  });

  test("conflicting config discovery roots refuse data-root resolution", () => {
    const ignoredRoot = mkdtempSync(join(tmpdir(), "lando-conf-ignored-"));
    writeFileSync(join(ignoredRoot, "config.yml"), "userDataRoot: /from/ignored\n");
    setEnv({
      HOME: "/home/test",
      XDG_DATA_HOME: "/xdg/data",
      LANDO_USER_CONF_ROOT: ignoredRoot,
      LANDO_CONFIG__user_conf_root: withConfRoot(),
    });
    writeConfig("userDataRoot: /from/overlay\n");

    try {
      expect(() => resolveUserDataRoot()).toThrow(RejectedEnvRoot);
    } finally {
      rmSync(ignoredRoot, { recursive: true, force: true });
    }
  });
});

describe("managed-file ledger derived paths", () => {
  test("managedFilesRoot derives <userDataRoot>/managed-files/<appId> from the resolved root", () => {
    setEnv({ HOME: "/home/test", XDG_DATA_HOME: "/xdg/data" });

    expect(managedFilesRoot("my-app")).toBe("/xdg/data/lando/managed-files/my-app");
  });

  test("managedFileLedger appends ledger.json under the managed-files app dir", () => {
    setEnv({ HOME: "/home/test", LANDO_USER_DATA_ROOT: "/lando/data" });

    expect(managedFileLedger("my-app")).toBe("/lando/data/managed-files/my-app/ledger.json");
  });

  test("an explicit userDataRoot override wins over the resolved root", () => {
    setEnv({ HOME: "/home/test", LANDO_USER_DATA_ROOT: "/ignored" });

    expect(managedFilesRoot("acme", "/explicit/root")).toBe("/explicit/root/managed-files/acme");
    expect(managedFileLedger("acme", "/explicit/root")).toBe("/explicit/root/managed-files/acme/ledger.json");
  });

  test("managedFileLedger honors the config.yml userDataRoot layer", () => {
    setEnv({ HOME: "/home/test", XDG_DATA_HOME: "/xdg/data" });

    expect(managedFileLedger("app", "/from/config")).toBe("/from/config/managed-files/app/ledger.json");
  });
});
