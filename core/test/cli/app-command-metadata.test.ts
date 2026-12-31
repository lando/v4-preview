import { expect, test } from "bun:test";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decodeAppCommandIndex } from "@lando/engine/cache/command-index";
import {
  appCommandCachePath,
  appPlanCachePath,
  appToolingCompilationCachePath,
} from "@lando/engine/cache/paths";
import { withAppDiscovery } from "@lando/landofile/operation-discovery";
import { makeLandoPaths } from "@lando/paths";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect } from "effect";
import { rebuildAppCommandIndex, refreshAppCache } from "../../src/cli/commands/app-cache-refresh.ts";
import { makeLandoRuntime } from "../../src/runtime/layer.ts";
import { makeFixture } from "./subprocess-support.ts";

test.each([
  ["service-free discovery", "{}", false, ""],
  ["task environment fallback", "{}", true, "    env: {API_TOKEN: fixture-secret-value}"],
  ["service contribution fallback", "{web: {type: node:22}}", true, ""],
] as const)(
  "%s publishes the same commands as a full refresh",
  async (_, services, shouldPlan, taskEnv) => {
    const { root, cacheRoot, env, cleanup } = await makeFixture("metadata");
    try {
      await writeFile(
        join(root, ".lando.yml"),
        `name: metadata
services: ${services}
includes:
  - source: ./tasks.yml
    kind: tooling
    namespace: docs
    internal: true
commandAliases:
  custom:
    hi: app:greet
toolingDefaults:
  service: ":host"
tooling:
  greet:
    cmd: echo hello
${taskEnv}
    flags:
      user:
        description: Who to greet
  broken:
    wrapper: true
  retired: false
`,
      );
      await writeFile(join(root, "tasks.yml"), "tooling:\n  build: echo build\n");
      await mkdir(join(root, ".lando/scripts"), { recursive: true });
      await writeFile(join(root, ".lando/scripts/shout.bun.sh"), "# ---\n# desc: Check\n# ---\necho check\n");

      await writeFile(
        join(root, ".lando/scripts/hidden.bun.sh"),
        "# ---\n# disabled: true\n# desc: Hidden\n# ---\necho no\n",
      );
      const { userConfRoot, userDataRoot } = makeLandoPaths({ env }).roots;
      const layer = makeLandoRuntime({
        bootstrap: "app",
        cwd: root,
        plugins: { policy: "bundled-only" },
        configSources: { user: false, env: false },
        config: {
          userCacheRoot: cacheRoot,
          userDataRoot,
          userConfRoot,
        },
      });
      const options = { cwd: root, cacheRoot, env };
      const command = appCommandCachePath(cacheRoot, "metadata", root);
      const tooling = appToolingCompilationCachePath(cacheRoot, root);
      const plan = Bun.file(appPlanCachePath(cacheRoot, "metadata", root));
      const readIndex = async () => {
        const bytes = await readFile(command);
        expect(await readFile(tooling)).toEqual(bytes);
        const payload = decodeAppCommandIndex(bytes);
        if (payload === null) throw new TypeError("Expected a readable command index");
        return { ...payload, generatedAtMs: 0 };
      };
      await Effect.runPromise(
        withAppDiscovery(
          root,
          rebuildAppCommandIndex(options).pipe(
            Effect.provideService(
              RuntimeProviderRegistry,
              makeTestRuntimeProviderRegistry({
                select: () => Effect.die("Discovery must use offline capabilities"),
              }),
            ),
            Effect.provide(layer),
          ),
        ),
      );
      expect(await plan.exists()).toBe(shouldPlan);
      const implicit = await readIndex();
      expect(JSON.stringify(implicit.entries)).not.toContain("fixture-secret-value");
      if (services !== "{}")
        expect(implicit.entries.find(({ id }) => id === "app:npm")).toMatchObject({
          _tag: "Ready",
          service: "web",
        });
      expect(implicit.aliasPolicy?.custom).toEqual({ hi: "app:greet" });
      expect(implicit.entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "app:docs:build", visibility: "internal" }),
          expect.objectContaining({
            id: "app:greet",
            _tag: "Ready",
            input: expect.objectContaining({ revision: expect.any(String) }),
          }),
          expect.objectContaining({ id: "app:broken", _tag: "Unavailable" }),
          expect.objectContaining({ id: "app:retired", _tag: "Disabled" }),
          expect.objectContaining({ id: "app:hidden", _tag: "Disabled", sourceKind: "bun-script" }),
          expect.objectContaining({ id: "app:shout", sourceKind: "bun-script" }),
        ]),
      );
      // The full writer can reuse cached entries. Remove both copies before comparison.
      await unlink(command);
      await unlink(tooling);
      await Effect.runPromise(
        withAppDiscovery(
          root,
          refreshAppCache({ ...options, capabilities: "declared-first", purpose: "create" }).pipe(
            Effect.provide(layer),
          ),
        ),
      );
      expect(await plan.exists()).toBe(true);
      expect(await readIndex()).toEqual(implicit);
    } finally {
      await cleanup();
    }
  },
  30_000,
);
