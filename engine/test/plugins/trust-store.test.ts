import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect } from "effect";

import { makePluginTrustStore } from "../../src/plugins/trust-store.ts";

test("concurrent trust changes from separate store handles all persist", async () => {
  // Given two plugin commands that each hold their own handle to one trust file
  const root = await mkdtemp(join(tmpdir(), "lando-trust-concurrent-"));
  const path = join(root, "plugin-trust.yml");
  const first = makePluginTrustStore(path);
  const second = makePluginTrustStore(path);
  try {
    // When they trust different plugins and an authoring root at the same time
    await Effect.runPromise(
      Effect.all(
        [
          first.trustPlugin("@acme/one"),
          second.trustPlugin("@acme/two"),
          first.trustPlugin("@acme/three"),
          second.trustAuthoringRoot(join(root, "authoring")),
        ],
        { concurrency: "unbounded" },
      ),
    );
    // Then no change overwrote another
    const state = await Effect.runPromise(first.read);
    expect(state.trustedPlugins).toEqual(["@acme/one", "@acme/three", "@acme/two"]);
    expect(state.trustedAuthoringRoots).toEqual([join(root, "authoring")]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an explicitly trusted authoring root includes ordinary dot-prefixed descendants", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lando-trust-dot-child-"));
  const store = makePluginTrustStore(join(dir, "plugin-trust.yml"));
  const root = join(dir, "authoring");
  try {
    await Effect.runPromise(store.trustAuthoringRoot(root));
    expect(await Effect.runPromise(store.isAuthoringRootTrusted(join(root, "..workspace")))).toBe(true);
    expect(await Effect.runPromise(store.isAuthoringRootTrusted(join(dir, "other")))).toBe(false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("escaped authoring roots round-trip without accumulating escapes on rewrites", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-trust-escaped-"));
  const path = join(root, "plugin-trust.yml");
  const store = makePluginTrustStore(path);
  const authoringRoot = join(root, 'authoring\\with"quote');
  try {
    await Effect.runPromise(store.trustAuthoringRoot(authoringRoot));
    const original = await Bun.file(path).text();
    expect((await Effect.runPromise(store.read)).trustedAuthoringRoots).toEqual([authoringRoot]);

    await Effect.runPromise(store.trustPlugin("@acme/plugin"));
    await Effect.runPromise(store.untrustPlugin("@acme/plugin"));
    expect(await Bun.file(path).text()).toBe(original);
    expect((await Effect.runPromise(store.read)).trustedAuthoringRoots).toEqual([authoringRoot]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a malformed trust file fails with the located YAML problem", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-trust-malformed-"));
  const path = join(root, "plugin-trust.yml");
  await Bun.write(path, 'trustedPlugins:\n  - "@acme/one"\n    extra: value\n');
  try {
    const error = await Effect.runPromise(Effect.flip(makePluginTrustStore(path).read));
    expect(error).toMatchObject({
      _tag: "ConfigError",
      message: expect.stringMatching(
        /^Malformed plugin trust YAML: Malformed YAML indentation at line 3, column 5/,
      ),
      remediation: expect.stringContaining("trustedPlugins/trustedAuthoringRoots"),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
