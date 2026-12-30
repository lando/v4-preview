import { expect } from "bun:test";
import { lstat, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case";

export const cases: readonly GuideCase[] = [
  {
    id: "linked-plugin-state-separation",
    reason:
      "Linked plugins store durable state under plugin-state/ without writing into the linked checkout, preserve state across unlink/relink, and migrate pre-upgrade state-only legacy directories (#3072).",
    tags: ["plugins", "authoring"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const pluginName = "@acme/lando-plugin-state-link";
        const dataRoot = join(context.testDir, "data");
        const cacheRoot = join(context.testDir, "cache");
        const confRoot = join(context.testDir, "conf");
        const checkoutA = join(context.testDir, "checkout-a");
        const checkoutB = join(context.testDir, "checkout-b");
        const env = {
          LANDO_USER_DATA_ROOT: dataRoot,
          LANDO_USER_CACHE_ROOT: cacheRoot,
          LANDO_USER_CONF_ROOT: confRoot,
        };

        const writeCheckout = async (dir: string) => {
          await mkdir(dir, { recursive: true });
          await Promise.all([
            Bun.write(
              join(dir, "package.json"),
              JSON.stringify({
                name: pluginName,
                version: "1.0.0",
                type: "module",
                landoPlugin: {
                  name: pluginName,
                  version: "1.0.0",
                  api: 4,
                  entry: "index.ts",
                  contributes: {
                    commands: [{ id: "statelink:bump", summary: "Increment plugin state counter." }],
                  },
                },
              }),
            ),
            Bun.write(
              join(dir, "index.ts"),
              `import { PluginState } from "@lando/sdk/services";
import { Effect, Schema } from "effect";

const Counter = Schema.Struct({ count: Schema.Int });

const bumpSpec = {
  id: "statelink:bump",
  namespace: "statelink",
  bootstrap: "minimal",
  resultSchema: Schema.Struct({ count: Schema.Int, path: Schema.String }),
  run: Effect.fn("StateLink.bump")(function* () {
    const state = yield* PluginState;
    const bucket = yield* state.open({
      key: "counter.json",
      schema: Counter,
      version: 1,
      lock: "advisory",
    });
    const next = yield* state.withLock(
      "counter",
      bucket.update((current) => ({ count: (current?.count ?? 0) + 1 })),
      { timeoutMs: 5_000 },
    );
    return { count: next.count, path: bucket.path };
  }),
};

export const commands = new Map([[bumpSpec.id, async () => bumpSpec]]);
`,
            ),
          ]);
        };

        // Seed a pre-upgrade state-only legacy directory at <userDataRoot>/plugins/<name>.
        const legacyDir = join(dataRoot, "plugins", "@acme", "lando-plugin-state-link");
        yield* Effect.promise(async () => {
          await Promise.all([
            writeCheckout(checkoutA),
            writeCheckout(checkoutB),
            mkdir(legacyDir, { recursive: true }),
          ]);
          await Bun.write(
            join(legacyDir, "counter.json"),
            JSON.stringify({ version: 1, data: { count: 4 } }),
          );
        });

        const runJson = (command: ReadonlyArray<string>) =>
          context.runCli([...command, "--format=json"], { env }).pipe(
            Effect.map((result) => ({
              ...result,
              body: JSON.parse(result.stdout) as {
                ok?: boolean;
                result?: { count?: number; path?: string; registryEntry?: string };
                error?: { _tag?: string };
              },
            })),
          );

        // Linking migrates the pre-upgrade legacy state directory cleanly instead of conflicting.
        const linkedA = yield* runJson(["meta:plugin:link", checkoutA]);
        expect(linkedA.exitCode, linkedA.stderr).toBe(0);
        const linkStats = yield* Effect.promise(() => lstat(legacyDir));
        expect(linkStats.isSymbolicLink()).toBe(true);

        // Running the linked plugin reads migrated state and never writes into checkoutA.
        const firstBump = yield* runJson(["statelink:bump"]);
        expect(firstBump.exitCode, `${firstBump.stdout}\n${firstBump.stderr}`).toBe(0);
        expect(firstBump.body).toMatchObject({
          ok: true,
          result: {
            count: 5,
            path: join(dataRoot, "plugin-state", "@acme", "lando-plugin-state-link", "counter.json"),
          },
        });
        expect((yield* Effect.promise(() => readdir(checkoutA))).sort()).toEqual([
          "index.ts",
          "package.json",
        ]);

        // Unlinking and relinking to checkoutB preserves state in plugin-state/ and leaves checkoutB clean.
        const unlinked = yield* runJson(["meta:plugin:unlink", pluginName]);
        expect(unlinked.exitCode, unlinked.stderr).toBe(0);

        const linkedB = yield* runJson(["meta:plugin:link", checkoutB]);
        expect(linkedB.exitCode, linkedB.stderr).toBe(0);

        const secondBump = yield* runJson(["statelink:bump"]);
        expect(secondBump.exitCode, secondBump.stderr).toBe(0);
        expect(secondBump.body).toMatchObject({
          ok: true,
          result: {
            count: 6,
            path: join(dataRoot, "plugin-state", "@acme", "lando-plugin-state-link", "counter.json"),
          },
        });
        expect((yield* Effect.promise(() => readdir(checkoutB))).sort()).toEqual([
          "index.ts",
          "package.json",
        ]);
      }),
  },
];
