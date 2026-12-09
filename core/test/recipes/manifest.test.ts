import { describe, expect, test } from "bun:test";
import { RecipeManifestParseError, RecipeManifestValidationError } from "@lando/sdk/errors";
import { parseLandofile } from "@lando/sdk/landofile";
import { Cause, Effect, Exit } from "effect";

import { bundledRecipe } from "../_support/bundled-recipe.ts";

const { source: nodePostgresRecipeSource, manifest: nodePostgresRecipeManifest } =
  bundledRecipe("node-postgres");

import { parseRecipeYaml } from "../../src/recipes/manifest/parser.ts";
import { validateRecipeManifestObject } from "../../src/recipes/manifest/service.ts";

const runParse = async (source: string, content: string) =>
  Effect.runPromiseExit(
    parseRecipeYaml({ source, content }).pipe(
      Effect.flatMap((parsed) => validateRecipeManifestObject(source, parsed)),
    ),
  );

const expectFailure = <E>(exit: Exit.Exit<unknown, E>): E => {
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) throw new Error("expected failure");
  const failure = Cause.findErrorOption(exit.cause);
  expect(failure._tag).toBe("Some");
  if (failure._tag !== "Some") throw new Error("expected tagged failure");
  return failure.value;
};

describe("Derived RecipeManifest validation — happy paths", () => {
  test("metadata: required id/title/description/version with optional authors/tags/requires", async () => {
    const yaml = `id: my-app
title: My App
description: A friendly app.
version: 1.2.3
authors:
  - Alice
  - Bob
tags:
  - sample
  - alpha
requires:
  lando: ^4.0.0
  hostTools:
    - git
`;
    const exit = await runParse("test://metadata", yaml);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    const manifest = exit.value;
    expect(manifest.id).toBe("my-app");
    expect(manifest.title).toBe("My App");
    expect(manifest.description).toBe("A friendly app.");
    expect(manifest.version).toBe("1.2.3");
    expect(manifest.authors).toEqual(["Alice", "Bob"]);
    expect(manifest.tags).toEqual(["sample", "alpha"]);
    expect(manifest.requires?.lando).toBe("^4.0.0");
    expect(manifest.requires?.hostTools).toEqual(["git"]);
  });

  test("metadata and prompts preserve deprecation notices", async () => {
    const yaml = `id: deprecated-recipe
title: Deprecated Recipe
description: Recipe declares deprecation metadata.
version: 0.1.0
deprecated:
  since: 4.2.0
  severity: warn
  note: Use a newer recipe.
prompts:
  - name: oldName
    type: text
    message: Old name?
    deprecated:
      since: 4.2.0
      severity: warn
      note: Use newName.
`;
    const exit = await runParse("test://deprecated-recipe", yaml);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    expect(exit.value.deprecated?.note).toBe("Use a newer recipe.");
    expect(exit.value.prompts?.[0]?.deprecated?.note).toBe("Use newName.");
  });

  test("prompts: each supported prompt type decodes", async () => {
    const yaml = `id: prompts-cover
title: Prompts
description: One prompt of each supported type.
version: 0.1.0
prompts:
  - name: title
    type: text
    message: Title?
    default: My Site
  - name: framework
    type: select
    message: Framework?
    choices:
      - laravel
      - symfony
  - name: features
    type: multiselect
    message: Features?
    choices:
      - value: redis
        label: Redis cache
      - value: queue
        label: Queue worker
        description: Background processor
  - name: install
    type: confirm
    message: Install deps now?
    default: true
  - name: workers
    type: number
    message: How many workers?
    default: 2
    validate:
      min: 1
      max: 8
  - name: dbPassword
    type: secret
    message: Database password?
    disposition:
      kind: secret-store
      field: services.app.environment.TOKEN
  - name: docroot
    type: path
    message: Docroot?
    default: web
    validate:
      exists: false
`;
    const exit = await runParse("test://prompts", yaml);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    const prompts = exit.value.prompts ?? [];
    expect(prompts.map((p) => p.type)).toEqual([
      "text",
      "select",
      "multiselect",
      "confirm",
      "number",
      "secret",
      "path",
    ]);
    expect(prompts[0]?.default).toBe("My Site");
    expect(prompts[3]?.default).toBe(true);
    expect(prompts[4]?.validate?.min).toBe(1);
    expect(prompts[4]?.validate?.max).toBe(8);
    expect(prompts[6]?.validate?.exists).toBe(false);
  });

  test("files: src/dest/when/mode fields decode", async () => {
    const yaml = `id: files-cover
title: Files
description: File manifest with every supported field.
version: 0.0.1
files:
  - src: templates/.lando.yml.tmpl
    dest: .lando.yml
  - src: assets/server.js
    dest: server.js
  - src: templates/script.sh.tmpl
    dest: bin/script.sh
    when: answers.installScript
    mode: "0755"
`;
    const exit = await runParse("test://files", yaml);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    const files = exit.value.files ?? [];
    expect(files).toHaveLength(3);
    expect(files[2]?.mode).toBe("0755");
    expect(files[2]?.when).toBe("answers.installScript");
  });

  test("auxiliary output retains its destination and template declaration", async () => {
    const yaml = `id: lando-output
title: Landofile Output
description: Recipe emits an auxiliary file.
version: 0.0.1
files:
  - src: templates/README.md.tmpl
    dest: README.md
`;
    const exit = await runParse("test://lando-output", yaml);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    const landofileEntry = exit.value.files?.find((f) => f.dest === "README.md");
    expect(landofileEntry).toBeDefined();
    expect(landofileEntry?.src).toBe("templates/README.md.tmpl");
  });
});

describe("Derived RecipeManifest validation — unsupported action rejections", () => {
  const baseHeader = `id: unsupported-rejection
title: rejection
description: Trigger one surface per case.
version: 0.0.1
`;

  test("prompt type `editor` is accepted", async () => {
    const yaml = `${baseHeader}prompts:
  - name: notes
    type: editor
    message: Notes?
`;
    const exit = await runParse("test://editor-accept", yaml);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    expect(exit.value.prompts?.[0]?.type).toBe("editor");
  });

  test("select without `choices:` is rejected", async () => {
    const yaml = `${baseHeader}prompts:
  - name: phpVersion
    type: select
    message: PHP version?
`;
    const exit = await runParse("test://choicesfrom-missing", yaml);
    const error = expectFailure(exit);
    expect(error).toBeInstanceOf(RecipeManifestValidationError);
    if (error instanceof RecipeManifestValidationError) {
      expect(error.issues.some((issue) => issue.message.includes("choices"))).toBe(true);
    }
  });

  test("top-level `deprecated:` validates the canonical notice contract", async () => {
    const yaml = `${baseHeader}deprecated:
  since: 4.2.0
  removeIn: 4.1.0
  note: replaced by node-postgres-v2
`;
    const exit = await runParse("test://beta-deprecated", yaml);
    const error = expectFailure(exit);
    expect(error).toBeInstanceOf(RecipeManifestValidationError);
    expect(error).toMatchObject({
      issues: [{ path: ["deprecated"], message: "removeIn must be a later release than since." }],
    });
  });

  test("per-prompt `deprecated:` validates the canonical notice contract", async () => {
    const yaml = `${baseHeader}prompts:
  - name: legacy
    type: text
    message: Legacy?
    deprecated:
      since: 4.2.0
      removeIn: 4.2.0
      note: removed in 5.0
`;
    const exit = await runParse("test://beta-prompt-deprecated", yaml);
    const error = expectFailure(exit);
    expect(error).toBeInstanceOf(RecipeManifestValidationError);
    expect(error).toMatchObject({
      issues: [
        { path: ["prompts", 0, "deprecated"], message: "removeIn must be a later release than since." },
      ],
    });
  });

  test("prompt type `editor` with a default and validate decodes successfully", async () => {
    const yaml = `${baseHeader}prompts:
  - name: notes
    type: editor
    message: Edit notes
    default: seed line
    validate:
      pattern: ".+"
      message: notes are required
`;
    const exit = await runParse("test://editor-default-accept", yaml);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    const prompt = exit.value.prompts?.[0];
    expect(prompt?.type).toBe("editor");
    expect(prompt?.validate?.message).toBe("notes are required");
  });
});

describe("Derived RecipeManifest validation — validation/parse errors", () => {
  test("unknown top-level key is rejected by strict decode", async () => {
    const yaml = `id: unknown-key
title: Unknown key
description: An undocumented top-level key.
version: 0.0.1
mystery: yes
`;
    const exit = await runParse("test://unknown-key", yaml);
    const error = expectFailure(exit);
    expect(error).toBeInstanceOf(RecipeManifestValidationError);
  });

  test("missing required field reports a validation error with issue path", async () => {
    const yaml = `id: missing-title
description: missing title.
version: 0.0.1
`;
    const exit = await runParse("/recipes/missing-title/recipe.yml", yaml);
    const error = expectFailure(exit);
    expect(error).toBeInstanceOf(RecipeManifestValidationError);
    if (error instanceof RecipeManifestValidationError) {
      expect(error.message).toContain("recipe.yml is invalid");
      expect(error.issues.some((i) => i.path.includes("title") || i.message.includes("title"))).toBe(true);
    }
  });

  test("duplicate prompt names are rejected by semantic validation", async () => {
    const yaml = `id: dup-prompts
title: Dup
description: dup names
version: 0.0.1
prompts:
  - name: appName
    type: text
    message: Name?
  - name: appName
    type: text
    message: Name again?
`;
    const exit = await runParse("test://dup-prompts", yaml);
    const error = expectFailure(exit);
    expect(error).toBeInstanceOf(RecipeManifestValidationError);
    if (error instanceof RecipeManifestValidationError) {
      const duplicate = error.issues.find((issue) => issue.message.includes("duplicate prompt name"));
      expect(duplicate?.path).toEqual(["prompts"]);
      expect(duplicate?.message).toBe('duplicate prompt name "appName".');
      expect(error.message).not.toContain("duplicate prompt name");
    }
  });

  test("`select` prompt without `choices:` is rejected", async () => {
    const yaml = `id: missing-choices
title: Missing choices
description: select missing choices
version: 0.0.1
prompts:
  - name: framework
    type: select
    message: Framework?
`;
    const exit = await runParse("test://missing-choices", yaml);
    const error = expectFailure(exit);
    expect(error).toBeInstanceOf(RecipeManifestValidationError);
    if (error instanceof RecipeManifestValidationError) {
      expect(error.issues.some((i) => i.message.includes("framework") && i.message.includes("choices"))).toBe(
        true,
      );
    }
  });

  test("`multiselect` prompt with empty `choices:` is rejected", async () => {
    const yaml = `id: empty-choices
title: Empty choices
description: multiselect with empty choices
version: 0.0.1
prompts:
  - name: features
    type: multiselect
    message: Features?
    choices: []
`;
    const exit = await runParse("test://empty-choices", yaml);
    const error = expectFailure(exit);
    expect(error).toBeInstanceOf(RecipeManifestValidationError);
    if (error instanceof RecipeManifestValidationError) {
      expect(
        error.issues.some((i) => i.message.includes("features") && i.message.includes("non-empty")),
      ).toBe(true);
    }
  });

  test("reserved `__proto__` key in recipe.yml is rejected at parse time", async () => {
    const yaml = `id: proto-pollution
title: Proto
description: attempted prototype pollution
version: 0.0.1
__proto__:
  polluted: true
`;
    const exit = await runParse("test://proto", yaml);
    const error = expectFailure(exit);
    expect(error).toBeInstanceOf(RecipeManifestParseError);
    if (error instanceof RecipeManifestParseError) {
      expect(error.message).toContain("__proto__");
    }
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
  });

  test("malformed YAML raises a tagged parse error with line info", async () => {
    const yaml = `id: bad
title: Bad
description: bad
version: 0.0.1
files:
\tfoo: bar
`;
    const exit = await runParse("test://bad", yaml);
    const error = expectFailure(exit);
    expect(error).toBeInstanceOf(RecipeManifestParseError);
    if (error instanceof RecipeManifestParseError) {
      expect(error.source).toBe("test://bad");
      expect(error.line).toBeGreaterThan(0);
    }
  });

  test.each([
    ["{", "mapping"],
    ["[", "array"],
  ])("names the unterminated %s collection", async (opener, kind) => {
    const failure = expectFailure(await runParse("recipe.yml", `x: ${opener}`));
    expect(failure).toMatchObject({ message: `Malformed YAML flow ${kind}`, line: 1, column: 4 });
  });

  test("simple inline flow mapping is rejected with a block rewrite in the message", async () => {
    const yaml = `id: flow
title: Flow
description: rejects flow mappings
version: 0.0.1
meta: {a: 1, b: 2}
`;
    const exit = await runParse("test://flow-simple", yaml);
    const error = expectFailure(exit);
    expect(error).toBeInstanceOf(RecipeManifestParseError);
    if (error instanceof RecipeManifestParseError) {
      expect(error.message).toContain("Inline objects are not supported");
      expect(error.message).toContain(
        ["Rewrite the flow mapping as a block mapping:", "meta:", "  a: 1", "  b: 2"].join("\n"),
      );
    }
  });

  test.each(["a.b", "a/b", "@key", "__proto__"])(
    "uses generic advice when a flow member %s cannot be rewritten for both parsers",
    async (key) => {
      const error = expectFailure(await runParse("test://flow-key", `meta: {${key}: "8.3"}`));
      expect(error).toBeInstanceOf(RecipeManifestParseError);
      if (!(error instanceof RecipeManifestParseError)) throw new Error("Expected recipe parse error");
      expect(error.message).toContain(
        "Rewrite the flow mapping as an indented block mapping; use a block sequence for mapping items.",
      );
      expect(error.message).not.toContain(`\n  ${key}:`);
    },
  );

  test.each(['meta: {version: "8.3", enabled: true}', "healthcheck: {disable: true}"])(
    "reparses concrete advice through both actual parsers: %s",
    (content) => {
      const source = "test://flow-rewrite";
      const result = Effect.runSync(Effect.result(parseRecipeYaml({ source, content })));
      if (result._tag !== "Failure") throw new Error("Expected rejected flow mapping");
      const rewrite = result.failure.message.split("\n").slice(1).join("\n");
      const expected = content.startsWith("meta")
        ? { meta: { version: "8.3", enabled: true } }
        : { healthcheck: { disable: true } };
      expect(Effect.runSync(parseRecipeYaml({ source, content: rewrite }))).toEqual(expected);
      expect(Effect.runSync(parseLandofile({ file: source, content: rewrite, cwd: "/app" }))).toEqual(
        expected,
      );
    },
  );

  test("nested inline flow mapping is rejected with a generic block suggestion", async () => {
    const yaml = `id: flow-nested
title: Flow nested
description: rejects nested flow mappings
version: 0.0.1
meta: {a: [1, 2]}
`;
    const exit = await runParse("test://flow-nested", yaml);
    const error = expectFailure(exit);
    expect(error).toBeInstanceOf(RecipeManifestParseError);
    if (error instanceof RecipeManifestParseError) {
      expect(error.message).toContain("Inline objects are not supported");
      expect(error.message).toContain(
        "Rewrite the flow mapping as an indented block mapping; use a block sequence for mapping items.",
      );
      expect(error.message).not.toContain("\n  a:");
    }
  });
});

describe("Derived RecipeManifest validation — bundled node-postgres recipe", () => {
  test("the built-in node-postgres carrier contains only auxiliary assets and authored prompts", async () => {
    const exit = await Effect.runPromiseExit(
      validateRecipeManifestObject(nodePostgresRecipeSource, nodePostgresRecipeManifest),
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    const manifest = exit.value;
    expect(manifest.id).toBe("node-postgres");
    expect(manifest.title).toBe("Node + Postgres");
    expect(manifest.files?.map((f) => f.dest)).toEqual(["package.json", "server.js"]);
    expect(manifest.prompts).toEqual([]);
    expect(manifest.snapshot?.assets.map((asset) => asset.dest)).toEqual(["package.json", "server.js"]);
    expect(manifest.messages?.[0]?.text).toContain("lando start");
  });
});
