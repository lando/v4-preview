import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { compileResolvedRecipe } from "../../src/recipes/compiled-source";
import { resolveRecipeSource } from "../../src/recipes/resolved-source";
import { resolveRecipeRef } from "../../src/recipes/source";
import { recipeTsConsent } from "../../src/recipes/ts-consent";

const withSources = async (run: (root: string) => Promise<void>, drops = false) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "recipe-composition-")));
  try {
    await mkdir(join(root, "parent"));
    await mkdir(join(root, "child"));
    await Bun.write(
      join(root, "parent", "recipe.yml"),
      `id: parent
title: Parent
description: Parent source
version: 1.0.0
options:
  enabled:
    type:
      kind: boolean
    default: true
  removed:
    type:
      kind: string
    default: old
config:
  services:
    web:
      image: parent:1
variants:
  - when: '{{ recipe.enabled }}'
    config:
      services:
        web:
          image: parent:2
files:
  - src: asset.bin
    dest: inherited.bin
  - src: asset.bin
    dest: replaced.bin
  - src: asset.bin
    dest: removed.bin
messages:
  - text: parent-ready
`,
    );
    await Bun.write(
      join(root, "child", "recipe.yml"),
      `id: child
title: Child
description: Child source
version: 2.0.0
extends: ../parent
options:
  enabled:
    type:
      kind: boolean
    default: false
${drops ? "  removed:\n    drop: true\n" : ""}
config:
  services:
    web:
      ports:
        - 8080
variants:
  - when: '{{ recipe.enabled }}'
    config:
      services:
        web:
          image: child:3
files:
  - src: asset.bin
    dest: replaced.bin
${drops ? "  - dest: removed.bin\n    drop: true\n" : ""}
messages:
  - text: finished
`,
    );
    await Bun.write(join(root, "parent", "asset.bin"), new Uint8Array([0, 255, 1]));
    await Bun.write(join(root, "child", "asset.bin"), "shadow");
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const resolveChild = (root: string) =>
  Effect.runPromise(
    resolveRecipeRef("./child", { cwd: root, recipeTsConsent: recipeTsConsent.granted }).pipe(
      Effect.flatMap((r) => resolveRecipeSource(r, { recipeTsConsent: recipeTsConsent.granted })),
    ),
  );

test.each(["parent", "child"])(
  "reports the declaring recipe's variant field for an invalid %s layer",
  async (id) => {
    await withSources(async (root) => {
      const path = join(root, id, "recipe.yml");
      const content = await Bun.file(path).text();
      await Bun.write(path, content.replace(`image: ${id}:${id === "parent" ? 2 : 3}`, "webroot: false"));
      const resolved = await resolveChild(root);
      const result = await Effect.runPromise(Effect.result(compileResolvedRecipe(resolved)));
      const authored = ["variants", 0, "config", "services", "web", "webroot"];
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          issues: [
            {
              path: authored,
              kind: "type",
              message: "Expected string",
              source: { layer: "recipe", recipe: id, file: path, path: authored },
            },
          ],
        },
      });
    });
  },
);

test("preserves declaring assets and messages when the resolved carrier is cloned", async () => {
  await withSources(async (root) => {
    const resolved = await resolveChild(root);
    const copied = structuredClone(resolved);
    const inherited = copied.files.find(({ value }) => value.dest === "inherited.bin");
    expect(inherited?.origin).toEqual({
      kind: "directory",
      root: join(root, "parent"),
      file: join(root, "parent", "recipe.yml"),
    });
    if (inherited?.origin.kind !== "directory") throw new Error("Expected directory declarations");
    expect(
      new Uint8Array(await Bun.file(join(inherited.origin.root, inherited.value.src)).arrayBuffer()),
    ).toEqual(new Uint8Array([0, 255, 1]));
    expect(copied.messages.map(({ value, origin, prefix }) => ({ value, origin, prefix }))).toEqual([
      {
        value: { text: "parent-ready" },
        origin: { kind: "directory", root: join(root, "parent"), file: join(root, "parent", "recipe.yml") },
        prefix: ["messages", 0],
      },
      {
        value: { text: "finished" },
        origin: { kind: "directory", root: join(root, "child"), file: join(root, "child", "recipe.yml") },
        prefix: ["messages", 0],
      },
    ]);
    expect(copied.files.find(({ value }) => value.dest === "replaced.bin")?.origin).toEqual({
      kind: "directory",
      root: join(root, "child"),
      file: join(root, "child", "recipe.yml"),
    });
  });
});

test.each([
  ["parent", "files", "dest: inherited.bin", ["files", 0, "when"]],
  ["child", "files", "dest: replaced.bin", ["files", 0, "when"]],
  ["parent", "messages", "text: parent-ready", ["messages", 0, "when"]],
  ["child", "messages", "text: finished", ["messages", 0, "when"]],
] as const)(
  "reports the authored %s %s condition instead of its composed position",
  async (id, _collection, line, path) => {
    await withSources(async (root) => {
      const manifest = join(root, id, "recipe.yml");
      await Bun.write(
        manifest,
        (await Bun.file(manifest).text()).replace(line, `${line}\n    when: options.missing`),
      );
      const result = await Effect.runPromise(Effect.result(compileResolvedRecipe(await resolveChild(root))));
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          issues: [
            {
              path,
              message: "Condition reads undeclared option 'missing'.",
              source: { layer: "recipe", recipe: id, file: manifest, path },
            },
          ],
        },
      });
    });
  },
);

test("attributes an inherited option's invalid default to the parent that declared it", async () => {
  await withSources(async (root) => {
    const manifest = join(root, "parent", "recipe.yml");
    await Bun.write(manifest, (await Bun.file(manifest).text()).replace("default: old", "default: 5"));
    const result = await Effect.runPromise(Effect.result(compileResolvedRecipe(await resolveChild(root))));
    const path = ["options", "removed", "default"];
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        issues: [
          { path, line: 13, column: 5, source: { layer: "recipe", recipe: "parent", file: manifest, path } },
        ],
      },
    });
  });
});

test("reports every composed mistake once, ordered by declaring recipe from the parent down", async () => {
  await withSources(async (root) => {
    // Given a child that drops an option both recipes' variants read and adds an option with a bad default
    const manifest = join(root, "child", "recipe.yml");
    await Bun.write(
      manifest,
      (await Bun.file(manifest).text()).replace(
        "  enabled:\n    type:\n      kind: boolean\n    default: false\n",
        "  enabled:\n    drop: true\n  extra:\n    type:\n      kind: string\n    default: 5\n",
      ),
    );
    // When
    const result = await Effect.runPromise(Effect.result(compileResolvedRecipe(await resolveChild(root))));
    // Then
    if (result._tag !== "Failure") throw new Error("Expected a compile failure");
    expect(result.failure.issues.map(({ path, reason, source }) => ({ path, reason, source }))).toEqual([
      {
        path: ["variants", 0, "when"],
        reason: "condition-invalid",
        source: {
          layer: "recipe",
          recipe: "parent",
          file: join(root, "parent", "recipe.yml"),
          path: ["variants", 0, "when"],
        },
      },
      {
        path: ["options", "extra", "default"],
        reason: "option-default",
        source: { layer: "recipe", recipe: "child", file: manifest, path: ["options", "extra", "default"] },
      },
      {
        path: ["variants", 0, "when"],
        reason: "condition-invalid",
        source: { layer: "recipe", recipe: "child", file: manifest, path: ["variants", 0, "when"] },
      },
    ]);
  });
});

const recipeYaml = (id: string, body: string) =>
  `id: ${id}\ntitle: ${id}\ndescription: Chain\nversion: 1.0.0\n${body}`;

/** Compile a chain written oldest first, each recipe extending the one before it. */
const chainFailure = async (recipes: readonly (readonly [id: string, body: string])[]) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "recipe-chain-")));
  try {
    for (const [index, [id, body]] of recipes.entries()) {
      const parent = recipes[index - 1];
      await Bun.write(
        join(root, id, "recipe.yml"),
        recipeYaml(id, `${parent === undefined ? "" : `extends: ../${parent[0]}\n`}${body}`),
      );
    }
    const requested = recipes.at(-1)?.[0];
    const result = await Effect.runPromise(
      Effect.result(
        resolveRecipeRef(`./${requested}`, { cwd: root, recipeTsConsent: recipeTsConsent.granted }).pipe(
          Effect.flatMap((r) => resolveRecipeSource(r, { recipeTsConsent: recipeTsConsent.granted })),
          Effect.flatMap(compileResolvedRecipe),
        ),
      ),
    );
    if (result._tag !== "Failure" || result.failure._tag !== "RecipeManifestValidationError")
      throw new Error("Expected a validation failure");
    return result.failure;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};
const summary = ({ issues }: Awaited<ReturnType<typeof chainFailure>>) =>
  issues.map(({ path, reason, source }) => [
    source?.layer === "recipe" ? source.recipe : undefined,
    path.join("."),
    reason,
  ]);

test("locates live condition and binding errors at the parent declaration", async () => {
  const failure = await chainFailure([
    [
      "parent",
      `options:
  token:
    type:
      kind: secret
    disposition:
      kind: secret-store
      field: services.web.environment.TOKEN
  flag:
    type:
      kind: optional
      inner:
        kind: boolean
  color:
    type:
      kind: string
    default: blue
config:
variants:
  - when: "{{ true }}"
    config:
      services:
        web:
          image: nginx
      runtime: 4
      includes: []
      lando: "*"
  - when: "{{ options.flag }}"
    config:
  - when: recipe.flag
    config:
  - when: "{{ recipe.token }}"
    config:
  - when: "{{ recipe.flag }}"
    config:
  - when: "{{ recipe.color }}"
    config:
`,
    ],
    ["child", "config:\n"],
  ]);
  const at = (line: number, message: string, fix?: string) =>
    expect.objectContaining({
      source: expect.objectContaining({
        recipe: "parent",
        file: expect.stringContaining(join("parent", "recipe.yml")),
      }),
      line,
      message: expect.stringContaining(message),
      ...(fix ? { suggestion: expect.stringContaining(fix) } : {}),
    });
  expect(failure.issues).toEqual(
    expect.arrayContaining([
      at(11, "defined only by a variant", "base config"),
      at(28, "cannot declare runtime", "cannot be conditional"),
      at(29, "cannot declare includes", "when:"),
      at(30, "cannot declare lando", "cannot be conditional"),
      at(31, "recipe.<option>, not options.<option>"),
      at(33, "enclosed in {{ and }}"),
      at(35, "secret option 'token'"),
      at(37, "optional option 'flag'", "default(recipe.flag"),
      at(39, "cannot resolve to a boolean"),
    ]),
  );
});

test("reports independent failures of every recipe in the chain, ancestors first", async () => {
  const bad = (option: string) =>
    `options:\n  ${option}:\n    type:\n      kind: string\n    default: 5\nconfig:\n  services:\n    ${option}:\n      webroot: false\n`;
  const failure = await chainFailure([
    ["oldest", bad("a")],
    ["middle", bad("b")],
    ["newest", bad("c")],
  ]);
  expect(summary(failure)).toEqual([
    ["oldest", "options.a.default", "option-default"],
    ["oldest", "config.services.a.webroot", "config-invalid"],
    ["middle", "options.b.default", "option-default"],
    ["middle", "config.services.b.webroot", "config-invalid"],
    ["newest", "options.c.default", "option-default"],
    ["newest", "config.services.c.webroot", "config-invalid"],
  ]);
  expect(failure).toMatchObject({ source: "newest", message: "Recipe source is invalid (6 issues)." });
});

test("reports an unreadable parent asset once, in authored order, beside the child's own failure", async () => {
  const failure = await chainFailure([
    [
      "parent",
      "config:\nfiles:\n  - src: absent\n    dest: notice\nmessages:\n  - text: hi\n    when: options.typo\n",
    ],
    ["child", "config:\n  services:\n    web:\n      webroot: false\n"],
  ]);
  expect(summary(failure)).toEqual([
    ["parent", "files.0.src", "asset-invalid"],
    ["parent", "messages.0.when", "condition-invalid"],
    ["child", "config.services.web.webroot", "config-invalid"],
  ]);
  expect(failure.issues[0]).toMatchObject({ line: 7, message: expect.stringContaining("absent") });
});

test("reports each ancestor's unreadable asset even though the requested recipe replaces both", async () => {
  const file = (src: string) => `config:\nfiles:\n  - src: ${src}\n    dest: recipe.copy\n`;
  const failure = await chainFailure([
    ["oldest", file("absent")],
    ["middle", file("missing")],
    ["newest", file("recipe.yml")],
  ]);
  expect(summary(failure)).toEqual([
    ["oldest", "files.0.src", "asset-invalid"],
    ["middle", "files.0.src", "asset-invalid"],
  ]);
});

test("reports a parent element again when the child gives it a different mistake", async () => {
  // Given a parent condition on an undeclared option, which the child then declares as a secret
  const failure = await chainFailure([
    ["parent", "config:\nvariants:\n  - when: '{{ recipe.token }}'\n    config:\n"],
    [
      "child",
      "options:\n  token:\n    type:\n      kind: secret\n    disposition:\n      kind: secret-store\n      field: services.web.environment.TOKEN\nconfig:\n",
    ],
  ]);
  expect(failure.issues.map(({ message, path }) => [path.join("."), message])).toEqual([
    ["variants.0.when", "Condition reads undeclared option 'token'."],
    ["variants.0.when", "Condition reads secret option 'token'."],
  ]);
});

test("attributes a mistake in a bundled parent to that recipe without a file", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "recipe-bundled-parent-")));
  try {
    await mkdir(join(root, "child"));
    await Bun.write(
      join(root, "child", "recipe.yml"),
      `id: child
title: Child
description: Child source
version: 1.0.0
extends: lamp
options:
  php:
    drop: true
config:
`,
    );
    const result = await Effect.runPromise(Effect.result(compileResolvedRecipe(await resolveChild(root))));
    expect(result._tag).toBe("Failure");
    if (result._tag !== "Failure") throw new Error("Expected a compile failure");
    expect(result.failure.issues.length).toBeGreaterThanOrEqual(1);
    expect(result.failure.issues).toContainEqual(
      expect.objectContaining({
        message: expect.stringContaining("'php'"),
        source: expect.objectContaining({ layer: "recipe", recipe: "lamp" }),
      }),
    );
    expect(
      result.failure.issues.every(
        (issue) =>
          issue.source !== undefined &&
          issue.source.layer === "recipe" &&
          issue.source.recipe === "lamp" &&
          !("file" in issue.source),
      ),
    ).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reports the authored file source path after a composed replacement", async () => {
  await withSources(async (root) => {
    const manifest = join(root, "child", "recipe.yml");
    await Bun.write(
      manifest,
      (await Bun.file(manifest).text()).replace("src: asset.bin", "src: missing.bin"),
    );
    const result = await Effect.runPromise(
      Effect.result(
        resolveRecipeRef("./child", { cwd: root, recipeTsConsent: recipeTsConsent.granted }).pipe(
          Effect.flatMap((r) => resolveRecipeSource(r, { recipeTsConsent: recipeTsConsent.granted })),
        ),
      ),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { issues: [{ path: ["files", 0, "src"] }] },
    });
  });
});

test("keeps parent base and variants before child layers when composing overrides and drops", async () => {
  await withSources(async (root) => {
    const composed = await resolveChild(root);
    expect(composed.sources.map(({ value }) => value.id)).toEqual(["parent", "child"]);
    expect(composed.source.id).toBe("child");
    expect(composed.source.options).toEqual({ enabled: { type: { kind: "boolean" }, default: false } });
    expect(composed.files.map(({ value }) => value.dest)).toEqual(["inherited.bin", "replaced.bin"]);
    expect(composed.source.messages?.map(({ text }) => text)).toEqual(["parent-ready", "finished"]);
    expect(composed.configLayers.map(({ value }) => value)).toEqual([
      { config: { services: { web: { image: "parent:1" } } } },
      { when: "{{ recipe.enabled }}", config: { services: { web: { image: "parent:2" } } } },
      { config: { services: { web: { ports: [8080] } } } },
      { when: "{{ recipe.enabled }}", config: { services: { web: { image: "child:3" } } } },
    ]);
  }, true);
});

test("changes parent evidence when an ancestor source changes", async () => {
  await withSources(async (root) => {
    const before = await resolveChild(root);
    const path = join(root, "parent", "recipe.yml");
    await Bun.write(path, (await Bun.file(path).text()).replace("parent:1", "parent:9"));
    const after = await resolveChild(root);
    expect(after.sources[0]?.evidence.contentDigest).not.toBe(before.sources[0]?.evidence.contentDigest);
    expect(after.sources[1]?.evidence.contentDigest).toBe(before.sources[1]?.evidence.contentDigest);
    expect(JSON.stringify(after.sources.map(({ evidence }) => evidence))).not.toContain(root);
  });
});

test("keeps portable source evidence stable when a local parent coordinate becomes absolute", async () => {
  await withSources(async (root) => {
    const before = await resolveChild(root);
    const path = join(root, "child/recipe.yml");
    await Bun.write(path, (await Bun.file(path).text()).replace("../parent", join(root, "parent")));
    const after = await resolveChild(root);
    expect(after.sources.map(({ evidence }) => evidence.contentDigest)).toEqual(
      before.sources.map(({ evidence }) => evidence.contentDigest),
    );
    expect(after.sources[1]?.evidence.rawDigest).not.toBe(before.sources[1]?.evidence.rawDigest);
  });
});

test("preserves an own __proto__ option through TypeScript inheritance", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "recipe-own-option-")));
  try {
    for (const id of ["parent", "child"]) {
      await mkdir(join(root, id));
      await Bun.write(
        join(root, id, "recipe.ts"),
        `export default {
          id: "${id}", title: "Example", description: "Example", version: "1.0.0",
          ${id === "child" ? 'extends: "../parent",' : ""}
          options: { ["__proto__"]: { type: { kind: "string" }, default: "${id}" } },
          config: {}
        };`,
      );
    }
    const resolved = await resolveChild(root);
    expect(Object.hasOwn(resolved.source.options ?? {}, "__proto__")).toBe(true);
    expect(Reflect.get(resolved.source.options ?? {}, "__proto__")).toEqual({
      type: { kind: "string" },
      default: "child",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
