import { expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireColdConfig, makeLandoPaths, resolveLandoRoots } from "@lando/paths";

test("equal requests retain captured files; another root override acquires the files again", () => {
  const userConfRoot = mkdtempSync(join(tmpdir(), "lando-cold-config-"));
  try {
    const file = join(userConfRoot, "config.yml");
    const env = { LANDO_USER_CONF_ROOT: userConfRoot };
    writeFileSync(file, "userDataRoot: /before\n");
    const { coldConfig } = acquireColdConfig({ env });
    writeFileSync(file, "userDataRoot: /after\n");

    expect(
      resolveLandoRoots({ env: { ...env }, sources: { user: true, env: true }, coldConfig }).userDataRoot,
    ).toBe("/before");
    expect(resolveLandoRoots({ env, userCacheRoot: "/new-cache", coldConfig }).userDataRoot).toBe("/after");
  } finally {
    rmSync(userConfRoot, { recursive: true, force: true });
  }
});

test("a snapshot keeps the time its files were read, and only a new read moves it", () => {
  const request = { env: {}, sources: { user: false, env: false } };
  try {
    setSystemTime(1_000);
    const { coldConfig } = acquireColdConfig(request);
    setSystemTime(2_000);
    expect(acquireColdConfig({ ...request, coldConfig }).coldConfig.readAt).toBe(1_000);
    expect(acquireColdConfig(request).coldConfig.readAt).toBe(2_000);
  } finally {
    setSystemTime();
  }
});

test.each([
  { platform: "darwin", home: "/first", cache: "/first/Library/Caches/Lando" },
  { platform: "linux", home: "/second", cache: "/second/.cache/lando" },
])("platform $platform and home $home select the requested defaults", ({ platform, home, cache }) => {
  const sources = { user: false, env: false };
  const { coldConfig } = acquireColdConfig({
    env: {},
    platform: "linux",
    rootOverrides: { home: "/first" },
    sources,
  });
  expect(makeLandoPaths({ env: {}, platform, home, sources, coldConfig }).roots.userCacheRoot).toBe(cache);
});

test("a changed env or nested host value cannot mutate the captured key", () => {
  const env = { LANDO_CONFIG__USER_DATA_ROOT: "/first" };
  const host = { telemetry: { enabled: true } };
  const sources = { user: false, env: true };
  const { coldConfig } = acquireColdConfig({ env, host, sources });
  env.LANDO_CONFIG__USER_DATA_ROOT = "/second";
  expect(resolveLandoRoots({ env, host, sources, coldConfig }).userDataRoot).toBe("/second");
  env.LANDO_CONFIG__USER_DATA_ROOT = "/first";
  host.telemetry.enabled = false;
  expect(
    acquireColdConfig({ env, host, sources, coldConfig }).setting(["telemetry", "enabled"]),
  ).toMatchObject({ _tag: "known", value: false });
});
