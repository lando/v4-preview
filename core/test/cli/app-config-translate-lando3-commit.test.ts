import { expect, test } from "bun:test";
import { basename, join } from "node:path";
import { makeConfigTranslators } from "@lando/lando3";
import { lintLandofile } from "@lando/landofile/lint";
import { parseLandofile } from "@lando/landofile/parser";
import { type BatchCheckpoint, makeManagedFileBatches } from "@lando/managed-file/batch";
import { acquireColdConfig } from "@lando/paths";
import { LANDOFILE_EDITOR_SCHEMA_URL, LandofileAuthoringFragmentNative } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { serviceTypeFacts } from "@lando/service-lando";
import { Effect, Schema } from "effect";
import { BUILTIN_RECIPE_SNAPSHOTS } from "../../src/recipes/builtin/snapshots.ts";
import { CliInvocation, processInvocationContext } from "../../src/runtime/invocation-context";
import { bundledRecipe } from "../_support/bundled-recipe.ts";
import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";
import { failure, originals, snapshot, withFixture } from "./translate-lando3-fixture.ts";

const { decomposer: wordpressDecomposer } = bundledRecipe("wordpress");

test("full write folds recipe content and backs up every overwritten or removed source", () =>
  withFixture(async ({ root, run }) => {
    // Given / When
    const invocation = processInvocationContext();
    const { coldConfig } = acquireColdConfig({
      env: { ...invocation.env, LANDO_USER_DATA_ROOT: join(root, ".lando.yml") },
    });
    const result = await Effect.runPromise(
      run({ write: true }).pipe(Effect.provideService(CliInvocation, { ...invocation, coldConfig })),
    );
    // Then
    expect(result.mode).toBe("write");
    if (result.mode !== "write") throw new Error("expected write");
    expect(result.removed).toEqual([join(root, ".lando.recipe.yml")]);
    expect(result.diagnostics.filter(({ compatibility }) => compatibility?._tag === "PhpExtensions")).toEqual(
      [
        expect.objectContaining({
          kind: "needs-review",
          keyPath: ["config", "php"],
          compatibility: expect.objectContaining({
            _tag: "PhpExtensions",
            service: "appserver",
            phpVersion: "8.3",
            missing: expect.arrayContaining(["soap"]),
          }),
        }),
      ],
    );
    expect(result.written.map((path) => basename(path)).sort()).toEqual([
      ".lando.dist.yml",
      ".lando.local.yml",
      ".lando.yml",
    ]);
    for (const [name, bytes] of Object.entries(originals)) {
      const backup = join(root, `${name}.bak.${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`);
      expect(result.backups).toContain(backup);
      expect(await Bun.file(backup).text()).toBe(bytes);
    }
    const files = await snapshot(root);
    expect(
      files[".lando.yml"]?.startsWith(`# yaml-language-server: $schema=${LANDOFILE_EDITOR_SCHEMA_URL}\n`),
    ).toBe(true);
    expect(files).not.toHaveProperty(".lando.recipe.yml");
    for (const [file, content] of Object.entries(files))
      await Effect.runPromise(
        parseLandofile({ file, content, cwd: root }).pipe(
          Effect.flatMap((value) =>
            Schema.decodeUnknownEffect(LandofileAuthoringFragmentNative)(value, {
              onExcessProperty: "error",
            }),
          ),
        ),
      );
    const canonical = Bun.YAML.parse(files[".lando.yml"] ?? "");
    expect(canonical).toMatchObject({ services: { appserver: { type: expect.any(String) } } });
    expect(canonical).not.toHaveProperty("services.appserver.extensions");
    expect(Bun.YAML.parse(files[".lando.dist.yml"] ?? "")).toMatchObject({
      services: { cache: { type: "redis:7" } },
    });
    expect(await Effect.runPromise(lintLandofile({ cwd: root }))).toMatchObject({ valid: true });
  }));

test("turning a recipe option off in a later file changes only that option", () =>
  withFixture(async ({ root, run, translators }) => {
    await Bun.write(
      join(root, ".lando.yml"),
      "name: native-removal\nrecipe: wordpress\nconfig: {redis: true}\n",
    );
    await Bun.write(join(root, ".lando.local.yml"), "config: {redis: false}\n");
    await Bun.write(join(root, ".lando.recipe.yml"), "services: {}\n");
    const load = makeConfigTranslators({
      serviceFacts: serviceTypeFacts(),
      decomposers: new Map([["wordpress", wordpressDecomposer]]),
      recipeOptions: BUILTIN_RECIPE_SNAPSHOTS,
      redactor: createRedactor("secrets"),
    }).get("lando3");
    if (load === undefined) throw new Error("Expected the Lando 3 translator.");
    const lando3 = await load();
    const result = await Effect.runPromise(
      run({ translators: [lando3, ...translators.filter(({ id }) => id !== "lando3")] }),
    );
    expect(result.mode).toBe("preview");
    if (result.mode !== "preview") throw new Error("Expected a translation preview.");
    const target = (name: string) => result.targets.find(({ path }) => basename(path) === name);
    expect(target(".lando.yml")?.content).toContain("    redis: true # true or false\n");
    expect(target(".lando.yml")?.content).toMatch(
      /\n# Edit the recipe options above [^\n]+\n# Matching entries [^\n]+\nvariants:\n/u,
    );
    const local = target(".lando.local.yml");
    expect(local?.content).toContain("redis: false # true or false");
    expect(local?.content).not.toContain("services:");
    expect(local?.content).not.toMatch(/!reset|!override/u);
    expect(
      result.diagnostics
        .filter(({ kind, compatibility }) => kind === "needs-review" && compatibility === undefined)
        .map(({ sourceId, keyPath, message }) => [
          sourceId,
          keyPath,
          message.split(" ").slice(0, 3).join(" "),
        ]),
    ).toEqual([
      [".lando.yml", ["recipe"], "Lando 4 doesn't"],
      [".lando.yml", ["recipe"], "Lando 4 doesn't"],
      [".lando.yml", ["recipe"], "Kept the login"],
    ]);
    expect(result.diagnostics.filter(({ compatibility }) => compatibility?._tag === "PhpExtensions")).toEqual(
      [
        expect.objectContaining({
          kind: "needs-review",
          sourceId: ".lando.yml",
          keyPath: ["recipe"],
          compatibility: expect.objectContaining({
            _tag: "PhpExtensions",
            service: "appserver",
            missing: expect.arrayContaining(["soap"]),
          }),
        }),
      ],
    );
  }));

test("comments each converted layer's options for its own recipe", () =>
  withFixture(async ({ root, run, translators }) => {
    await Bun.write(join(root, ".lando.yml"), "name: switched\nrecipe: drupal11\nconfig: {webroot: web}\n");
    await Bun.write(join(root, ".lando.local.yml"), "recipe: lemp\n");
    await Bun.write(join(root, ".lando.recipe.yml"), "services: {}\n");
    const load = makeConfigTranslators({
      serviceFacts: serviceTypeFacts(),
      decomposers: new Map([
        ["drupal", bundledRecipe("drupal").decomposer],
        ["lemp", bundledRecipe("lemp").decomposer],
      ]),
      recipeOptions: BUILTIN_RECIPE_SNAPSHOTS,
      redactor: createRedactor("secrets"),
    }).get("lando3");
    if (load === undefined) throw new Error("Expected the Lando 3 translator.");
    const lando3 = await load();
    const result = await Effect.runPromise(
      run({ translators: [lando3, ...translators.filter(({ id }) => id !== "lando3")] }),
    );
    if (result.mode !== "preview") throw new Error("Expected a translation preview.");
    const canonical = result.targets.find(({ layer }) => layer === "canonical")?.content;
    expect(canonical).toContain("webserver: apache # apache or nginx");
    expect(canonical).toContain("testing: false # true or false");
    expect(result.targets.find(({ layer }) => layer === "local")?.content).toContain("id: lemp");
  }));

const boundaries: readonly (readonly [BatchCheckpoint, number, "unchanged" | "converted"])[] = [
  ["staging-recorded", -1, "unchanged"],
  ["stage-created", 0, "unchanged"],
  ["stage-created", 1, "unchanged"],
  ["stage-created", 2, "unchanged"],
  ["prepared", -1, "unchanged"],
  ["committing", -1, "converted"],
  ["after-mutation", 0, "converted"],
  ["after-mutation", 1, "converted"],
  ["after-mutation", 2, "converted"],
  ["after-mutation", 3, "converted"],
  ["committed", -1, "converted"],
];

test("managed recovery commits the same extension restoration shown in preview", () =>
  withFixture(async ({ root, run, journalRoot }) => {
    const options = { restorePhpExtensions: true };
    const preview = await Effect.runPromise(run(options));
    if (preview.mode !== "preview") throw new Error("expected preview");
    const converted = Object.fromEntries(
      preview.targets.map((target) => [basename(target.path), target.content]),
    );
    expect(Bun.YAML.parse(converted[".lando.yml"] ?? "")).toMatchObject({
      services: { appserver: { extensions: expect.arrayContaining(["soap"]) } },
    });

    const interrupted = await failure(
      run({
        ...options,
        write: true,
        transactionCheckpoint: (point, index) =>
          point === "after-mutation" && index === 0 ? Effect.fail("interrupted") : Effect.void,
      }),
    );
    expect(interrupted).toMatchObject({ _tag: "Failure", failure: { _tag: "ConfigTranslateError" } });
    const batches = makeManagedFileBatches({ journalRoot, privateFileAccess: ownerOnlyFileAccess });
    const lateLayer = Bun.file(join(root, ".lando.user.yml"));
    await Bun.write(lateLayer, "services: {appserver: {image: custom}}\n");
    const conflict = await failure(Effect.scoped(batches.recover(root)));
    expect(conflict).toMatchObject({ _tag: "Failure", failure: { conflicting: [".lando.user.yml"] } });
    await lateLayer.delete();
    await Effect.runPromise(Effect.scoped(batches.recover(root)));
    expect(await snapshot(root)).toEqual(converted);
  }));

test.each(boundaries)("settles an interrupted write at %s/%i as %s", (point, index, outcome) =>
  withFixture(async ({ root, run, journalRoot }) => {
    // Given
    const preview = await Effect.runPromise(run());
    if (preview.mode !== "preview") throw new Error("expected preview");
    const converted = Object.fromEntries(
      preview.targets.map((target) => [basename(target.path), target.content]),
    );
    // When
    const result = await failure(
      run({
        write: true,
        transactionCheckpoint: (at, i) =>
          at === point && i === index ? Effect.fail("interrupted") : Effect.void,
      }),
    );
    // Then
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ConfigTranslateError" } });
    const batches = makeManagedFileBatches({ journalRoot, privateFileAccess: ownerOnlyFileAccess });
    await Effect.runPromise(Effect.scoped(batches.recover(root)));
    expect(await snapshot(root)).toEqual(outcome === "unchanged" ? originals : converted);
  }),
);
test.each([
  ["recovering", -1],
  ["after-recovery-mutation", 0],
  ["after-recovery-mutation", 1],
  ["after-recovery-mutation", 2],
  ["after-recovery-mutation", 3],
  ["recovered", -1],
] as const)("resumes interrupted recovery at %s/%d", (point, index) =>
  withFixture(async ({ root, run, journalRoot }) => {
    // Given
    const preview = await Effect.runPromise(run());
    if (preview.mode !== "preview") throw new Error("expected preview");
    expect(
      await failure(
        run({
          write: true,
          transactionCheckpoint: (at) => (at === "committing" ? Effect.fail("interrupted") : Effect.void),
        }),
      ),
    ).toMatchObject({ _tag: "Failure" });
    // When
    const recovery = makeManagedFileBatches({
      journalRoot,
      privateFileAccess: ownerOnlyFileAccess,
      checkpoint: (at, i) => (at === point && i === index ? Effect.fail("interrupted") : Effect.void),
    });
    const result = await failure(Effect.scoped(recovery.recover(root)));
    // Then
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ManagedFileTransactionError" } });
    const batches = makeManagedFileBatches({ journalRoot, privateFileAccess: ownerOnlyFileAccess });
    await Effect.runPromise(Effect.scoped(batches.recover(root)));
    expect(await snapshot(root)).toEqual(
      Object.fromEntries(preview.targets.map((target) => [basename(target.path), target.content])),
    );
  }),
);
