import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { PathsService, StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { Effect } from "effect";
import { type AppConfigWriteOptions, appConfigSet } from "../../src/operations/app-config-write.ts";

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-app-config-inference-"));
  await writeFile(
    join(root, ".lando.yml"),
    "name: inference\nservices:\n  appserver:\n    type: php:8.3\n  web:\n    type: lando\n",
  );
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const set = (options: AppConfigWriteOptions) =>
  Effect.runPromise(
    appConfigSet({ cwd: root, ...options }).pipe(
      Effect.provideService(
        StateStore,
        makeStateStore({
          privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
          roots: {
            userConfRoot: join(root, ".state"),
            userCacheRoot: join(root, ".state"),
            userDataRoot: join(root, ".state"),
            systemPluginRoot: join(root, ".state"),
          },
        }),
      ),
      Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: join(root, ".state") })),
      Effect.provide(PrivateFileAccessService.layer),
      Effect.result,
    ),
  );

interface SavedLandofile {
  readonly services: Record<string, Record<string, unknown>>;
  readonly recipe?: { readonly options: Record<string, unknown> };
  readonly variants?: ReadonlyArray<{
    readonly config: { readonly services: Record<string, Record<string, unknown>> };
  }>;
}
const saved = async (): Promise<SavedLandofile> =>
  Bun.YAML.parse(await readFile(join(root, ".lando.yml"), "utf8")) as SavedLandofile;

describe("app:config:set boolean inference", () => {
  test.each([
    ["services.appserver.dbClient", "false", false],
    ["services.appserver.composer", "false", false],
    ["services.appserver.xdebug", "false", false],
    ["services.appserver.xdebug", "true", true],
    ["services.appserver.appMount", "false", false],
    ["services.appserver.ini.display_errors", "false", false],
    // Environment and label maps normalize a boolean to the same "false" text
    // at runtime, so the schema rule applies uniformly; --type string is the
    // escape hatch when the quoted spelling is what the author wants.
    ["services.web.environment.FLAG", "false", false],
    ["services.web.labels.flag", "true", true],
    ["services.web.dotenv.values.FLAG", "false", false],
  ])("writes %s %s as a boolean", async (key, value, expected) => {
    const result = await set({ key, value });
    expect(result).toMatchObject({ _tag: "Success" });
    const tree = await saved();
    const leaf = key
      .split(".")
      .reduce<unknown>((node, segment) => (node as Record<string, unknown> | undefined)?.[segment], tree);
    expect(leaf).toBe(expected);
  });

  test("keeps text on a string-only key", async () => {
    const result = await set({ key: "services.web.type", value: "false" });
    expect(result).toMatchObject({ _tag: "Success" });
    expect((await saved()).services.web?.type).toBe("false");
  });

  test("keeps a version-shaped value as text", async () => {
    const result = await set({ key: "services.appserver.composer", value: "2" });
    expect(result).toMatchObject({ _tag: "Success" });
    expect((await saved()).services.appserver?.composer).toBe("2");
  });

  test("--type string still writes text on a boolean-or-text key", async () => {
    const result = await set({ key: "services.appserver.xdebug", value: "false", type: "string" });
    expect(result).toMatchObject({ _tag: "Success" });
    expect((await saved()).services.appserver?.xdebug).toBe("false");
  });

  test("an exact boolean the key does not accept stays text", async () => {
    // composer accepts only `false` as a boolean, so "true" keeps the
    // text-first interpretation instead of becoming a boolean.
    const result = await set({ key: "services.appserver.composer", value: "true" });
    expect(result).toMatchObject({ _tag: "Success" });
    expect((await saved()).services.appserver?.composer).toBe("true");
  });

  test("recipe options keep the kind of the authored value", async () => {
    await writeFile(
      join(root, ".lando.yml"),
      'name: inference\nrecipe:\n  id: custom\n  options:\n    testing: "false"\nservices:\n  web:\n    type: lando\n',
    );
    const result = await set({ key: "recipe.options.testing", value: "true" });
    expect(result).toMatchObject({ _tag: "Success" });
    expect((await saved()).recipe?.options.testing).toBe("true");
  });

  test("a multiline yaml mapping value replaces a list entry", async () => {
    await writeFile(
      join(root, ".lando.yml"),
      "name: inference\nservices:\n  web:\n    type: lando\n    schedule:\n      - name: old\n        every: 0 1 * * *\n        run: echo old\n",
    );
    const mapping = "name: nightly\nevery: 0 2 * * *\nrun: echo nightly";
    const result = await set({
      key: "services.web.schedule[0]",
      value: mapping,
      redactValue: true,
      type: "yaml",
    });
    expect(result).toMatchObject({ _tag: "Success" });
    expect((await saved()).services.web?.schedule).toEqual([
      { name: "nightly", every: "0 2 * * *", run: "echo nightly" },
    ]);
  });

  test("a variant config boolean-or-text key writes a boolean", async () => {
    await writeFile(
      join(root, ".lando.yml"),
      "name: inference\nservices:\n  appserver:\n    type: php:8.3\nvariants:\n  - when: true\n    config:\n      services:\n        appserver:\n          xdebug: debug\n",
    );
    const result = await set({ key: "variants[0].config.services.appserver.xdebug", value: "false" });
    expect(result).toMatchObject({ _tag: "Success" });
    expect((await saved()).variants?.[0]?.config.services.appserver?.xdebug).toBe(false);
  });
});
