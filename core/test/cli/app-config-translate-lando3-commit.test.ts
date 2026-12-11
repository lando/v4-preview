import { expect, test } from "bun:test";
import { basename, join } from "node:path";
import { makeConfigTranslators } from "@lando/lando3";
import { lintLandofile } from "@lando/landofile/lint";
import { parseLandofile } from "@lando/landofile/parser";
import { acquireColdConfig } from "@lando/paths";
import { LANDOFILE_EDITOR_SCHEMA_URL, LandofileAuthoringFragmentNative } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { serviceTypeFacts } from "@lando/service-lando";
import { Effect, Schema } from "effect";
import { CliInvocation, processInvocationContext } from "../../src/runtime/invocation-context";
import { bundledRecipe } from "../_support/bundled-recipe.ts";
import { originals, snapshot, withFixture } from "./translate-lando3-fixture.ts";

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
    expect(Bun.YAML.parse(files[".lando.dist.yml"] ?? "")).toMatchObject({
      services: { cache: { type: "redis:7" } },
    });
    expect(await Effect.runPromise(lintLandofile({ cwd: root }))).toMatchObject({ valid: true });
  }));

test("a layered recipe removal emits native tags without relocation diagnostics", () =>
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
      redactor: createRedactor("secrets"),
    }).get("lando3");
    if (load === undefined) throw new Error("Expected the Lando 3 translator.");
    const lando3 = await load();
    const result = await Effect.runPromise(
      run({ translators: [lando3, ...translators.filter(({ id }) => id !== "lando3")] }),
    );
    expect(result.mode).toBe("preview");
    if (result.mode !== "preview") throw new Error("Expected a translation preview.");
    const local = result.targets.find(({ path }) => basename(path) === ".lando.local.yml");
    expect(local?.content).toContain("!reset");
    expect(local?.content).toContain("!override");
    expect(
      result.diagnostics.filter(({ kind }) => kind === "needs-review").map(({ keyPath }) => keyPath),
    ).toEqual([["recipe"], ["recipe"]]);
  }));
