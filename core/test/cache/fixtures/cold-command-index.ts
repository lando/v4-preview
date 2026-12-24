import { expect } from "bun:test";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type AppCommandIndexPayload,
  decodeAppCommandIndex,
  encodeAppCommandIndex,
} from "@lando/engine/cache/command-index";
import { readColdAppCommandIndex } from "@lando/engine/cache/command-index-cold";
import { readAppCommandCacheForCwdDetailed } from "@lando/engine/cache/command-index-writer";
import { appToolingCompilationCachePath } from "@lando/engine/cache/paths";
import { appDataIdentityBucketSpec } from "@lando/engine/planner/data-identity";
import { makeLandoPaths } from "@lando/paths";
import { appIdentityKey } from "@lando/sdk/digest";
import { AbsolutePath } from "@lando/sdk/schema";
import { StateStore } from "@lando/sdk/services";
import * as DiskStateStore from "@lando/state-store/service";
import { Effect } from "effect";
import { SOURCE_CLI_DEADLINE_MS, makeFixture, runSource } from "../../cli/subprocess-support.ts";

export type Fixture = Awaited<ReturnType<typeof makeFixture>>;
export const script = (summary: string, body = "echo before") =>
  `# ---\n# desc: ${summary}\n# ---\n${body}\n`;
export const project = '{"packageManager":"npm@10.10.0"}';

export const invoke = async (root: string, env: Record<string, string>, args: readonly string[]) => {
  const result = await runSource({ root, env, deadlineMs: SOURCE_CLI_DEADLINE_MS }, [
    ...args,
    "--format=json",
  ]);
  expect(result.exitCode, result.stdout + result.stderr).toBe(0);
};

export const withIndex = async (run: (fixture: Fixture) => Promise<void>) => {
  const created = await makeFixture("cold-index");
  const fixture = { ...created, root: await realpath(created.root) };
  const { root } = fixture;
  const env = { ...fixture.env, LANDO_COMPLETION_FIXTURE: "before" };
  try {
    await mkdir(join(root, "web", "src"), { recursive: true });
    await mkdir(join(root, ".lando/scripts"), { recursive: true });
    await Promise.all([
      writeFile(
        join(root, ".lando.yml"),
        [
          "name: completion-parity",
          "runtime: 4",
          'lando: ">=4"',
          "includes: [./local.yml]",
          "services:",
          "  node:",
          "    type: node:22",
          "    packageRoot: web",
          "    environment:",
          `      VALUE: "{{ load('./value.txt') | text }}"`,
          '      EXTERNAL: "{{ env.LANDO_COMPLETION_FIXTURE }}"',
          "",
        ].join("\n"),
      ),
      writeFile(join(root, ".lando.local.yml"), "x-local: enabled\n"),
      writeFile(join(root, ".lando.lock.yml"), "includes:\n"),
      writeFile(join(root, "local.yml"), "tooling:\n  shadow:\n    cmd: echo\n"),
      writeFile(join(root, "value.txt"), "before"),
      writeFile(join(root, "package.json"), project),
      writeFile(join(root, ".lando/scripts/change.bun.sh"), script("Before")),
      writeFile(join(root, ".lando/scripts/stay.bun.sh"), script("Unaffected")),
      writeFile(join(root, ".lando/scripts/shadow.bun.sh"), script("Shadowed")),
      writeFile(join(root, ".lando/scripts/collide+pair.bun.sh"), script("First")),
      writeFile(join(root, ".lando/scripts/collide=pair.bun.sh"), script("Second")),
    ]);
    await invoke(root, env, ["app:cache:refresh"]);
    await run({ ...fixture, env });
  } finally {
    await fixture.cleanup();
  }
};

export const readers = (fixture: Fixture, env = fixture.env) => {
  const cwd = join(fixture.root, "web", "src");
  const paths = { env };
  const roots = makeLandoPaths(paths).roots;
  return {
    cold: () => readColdAppCommandIndex({ cwd, env, paths }),
    dispatch: () => Effect.runPromise(readAppCommandCacheForCwdDetailed({ cwd, env, roots })),
  };
};

export const patchIndex = async ({ root, cacheRoot }: Fixture, patch: Partial<AppCommandIndexPayload>) => {
  const path = appToolingCompilationCachePath(cacheRoot, root);
  const payload = decodeAppCommandIndex(await readFile(path));
  if (payload === null) throw new TypeError("Expected a readable fixture command index");
  await writeFile(path, encodeAppCommandIndex({ ...payload, ...patch }));
};

const identityBucket = (root: string) =>
  appDataIdentityBucketSpec({ appRoot: AbsolutePath.make(root), ownerKey: appIdentityKey("owner", root) });

export const identityPath = ({ root, env }: Fixture) => {
  const { namespace, key } = identityBucket(root);
  return join(makeLandoPaths({ env }).roots.userDataRoot, namespace, key);
};

export const setIdentity = ({ root, env }: Fixture, name: string) =>
  Effect.runPromise(
    Effect.flatMap(StateStore, (store) => store.open(identityBucket(root))).pipe(
      Effect.flatMap((bucket) => bucket.set({ name, appRoot: AbsolutePath.make(root) })),
      Effect.provide(DiskStateStore.layerAt(makeLandoPaths({ env }).roots)),
    ),
  );
