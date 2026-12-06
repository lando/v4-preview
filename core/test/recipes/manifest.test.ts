import { describe, expect, test } from "bun:test";
import { RecipeManifestParseError, RecipeManifestValidationError } from "@lando/sdk/errors";
import { parseLandofile } from "@lando/sdk/landofile";
import { formatValidationIssueLine } from "@lando/sdk/schema";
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

  test("runs: explicit allowlist decodes and is preserved", async () => {
    const yaml = `id: run-allowlist
title: Run allowlist
description: Recipe declares canonical commands it may run.
version: 0.1.0
runs:
  - git
  - composer
`;
    const exit = await runParse("test://runs", yaml);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    expect(exit.value.runs).toEqual(["git", "composer"]);
  });

  test("fetchAllowlist: URL globs decode and are preserved", async () => {
    const yaml = `id: fetch-allowlist
title: Fetch allowlist
description: Recipe declares the hosts it may fetch from.
version: 0.1.0
fetchAllowlist:
  - https://api.example.com/**
  - https://registry.lando.dev/recipes/*
`;
    const exit = await runParse("test://fetch", yaml);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    expect(exit.value.fetchAllowlist).toEqual([
      "https://api.example.com/**",
      "https://registry.lando.dev/recipes/*",
    ]);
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
      kind: init-only
      sink:
        kind: stdin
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

  test("files: src/dest/when/mode/template/engine fields decode", async () => {
    const yaml = `id: files-cover
title: Files
description: File manifest with every supported field.
version: 0.0.1
files:
  - src: templates/.lando.yml.tmpl
    dest: .lando.yml
    template: true
  - src: assets/server.js
    dest: server.js
    template: false
  - src: templates/script.sh.tmpl
    dest: bin/script.sh
    when: answers.installScript
    mode: "0755"
    engine: handlebars
`;
    const exit = await runParse("test://files", yaml);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    const files = exit.value.files ?? [];
    expect(files).toHaveLength(3);
    expect(files[2]?.mode).toBe("0755");
    expect(files[2]?.engine).toBe("handlebars");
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
    template: true
`;
    const exit = await runParse("test://lando-output", yaml);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    const landofileEntry = exit.value.files?.find((f) => f.dest === "README.md");
    expect(landofileEntry).toBeDefined();
    expect(landofileEntry?.template).toBe(true);
  });

  test("postInit: message / guarded command / bun.install all validate", async () => {
    const yaml = `id: post-init
title: Post init
description: One of each supported post-init action.
version: 0.0.1
prompts:
  - name: start
    type: confirm
    message: Start services?
    default: false
postInit:
  - type: message
    text: Done!
  - type: command
    cmd: app:start
    when: "{{ options.start }}"
    args:
      - --yes
  - type: bun
    verb: install
    cwd: .
`;
    const exit = await runParse("test://post-init", yaml);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    const actions = exit.value.postInit ?? [];
    expect(actions.map((a) => a.type)).toEqual(["message", "command", "bun"]);
    const command = actions[1];
    expect(command?.type).toBe("command");
    if (command?.type === "command") {
      expect(command.cmd).toBe("app:start");
      expect(command.args).toEqual(["--yes"]);
    }
    const bun = actions[2];
    expect(bun?.type).toBe("bun");
    if (bun?.type === "bun") {
      expect(bun.verb).toBe("install");
      expect(bun.cwd).toBe(".");
    }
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

  test("prompt `choicesFrom:` is accepted (no static choices required)", async () => {
    const yaml = `${baseHeader}prompts:
  - name: phpVersion
    type: select
    message: PHP version?
    choicesFrom:
      command: services:list
      args:
        - --type=php
      parse: lines
`;
    const exit = await runParse("test://choicesfrom-accept", yaml);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    const prompt = exit.value.prompts?.[0];
    expect(prompt?.choicesFrom?.command).toBe("services:list");
    expect(prompt?.choicesFrom?.args).toEqual(["--type=php"]);
    expect(prompt?.choicesFrom?.parse).toBe("lines");
    expect(prompt?.choices).toBeUndefined();
  });

  test("select with neither `choices:` nor `choicesFrom:` is rejected", async () => {
    const yaml = `${baseHeader}prompts:
  - name: phpVersion
    type: select
    message: PHP version?
`;
    const exit = await runParse("test://choicesfrom-missing", yaml);
    const error = expectFailure(exit);
    expect(error).toBeInstanceOf(RecipeManifestValidationError);
    if (error instanceof RecipeManifestValidationError) {
      expect(error.issues.some((issue) => issue.message.includes("choicesFrom"))).toBe(true);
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

describe("Derived RecipeManifest validation — postInit bun verbs", () => {
  const baseHeader = `id: bun-verbs
title: Bun verbs
description: Exercises each supported bun verb.
version: 0.0.1
`;

  test("bun `script` decodes with script path and args", async () => {
    const yaml = `${baseHeader}postInit:
  - type: bun
    verb: script
    script: templates/setup.bun.sh
    args:
      - --quiet
`;
    const exit = await runParse("test://bun-script", yaml);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    const action = exit.value.postInit?.[0];
    expect(action?.type).toBe("bun");
    if (action?.type === "bun" && action.verb === "script") {
      expect(action.script).toBe("templates/setup.bun.sh");
      expect(action.args).toEqual(["--quiet"]);
    }
  });

  test("bun `add` decodes across dependency categories", async () => {
    const yaml = `${baseHeader}postInit:
  - type: bun
    verb: add
    dependencies:
      - react
    devDependencies:
      - typescript
`;
    const exit = await runParse("test://bun-add", yaml);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    const action = exit.value.postInit?.[0];
    if (action?.type === "bun" && action.verb === "add") {
      expect(action.dependencies).toEqual(["react"]);
      expect(action.devDependencies).toEqual(["typescript"]);
    }
  });

  test("bun `create` decodes with template and dest", async () => {
    const yaml = `${baseHeader}postInit:
  - type: bun
    verb: create
    template: vite
    dest: client
`;
    const exit = await runParse("test://bun-create", yaml);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    const action = exit.value.postInit?.[0];
    if (action?.type === "bun" && action.verb === "create") {
      expect(action.template).toBe("vite");
      expect(action.dest).toBe("client");
    }
  });

  test("bun `run` decodes with a package.json script name", async () => {
    const yaml = `${baseHeader}postInit:
  - type: bun
    verb: run
    script: build
`;
    const exit = await runParse("test://bun-run", yaml);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    const action = exit.value.postInit?.[0];
    if (action?.type === "bun" && action.verb === "run") {
      expect(action.script).toBe("build");
    }
  });

  test("bun `add` with no dependency category is rejected at validate time", async () => {
    const yaml = `${baseHeader}postInit:
  - type: bun
    verb: add
`;
    const exit = await runParse("test://bun-add-empty", yaml);
    const error = expectFailure(exit);
    expect(error).toBeInstanceOf(RecipeManifestValidationError);
    if (error instanceof RecipeManifestValidationError) {
      expect(error.issues.some((issue) => issue.message.includes("add"))).toBe(true);
    }
  });

  test("bun `add` with a flag-like package spec is rejected at validate time", async () => {
    const yaml = `${baseHeader}postInit:
  - type: bun
    verb: add
    dependencies:
      - --global
`;
    const exit = await runParse("test://bun-add-flag", yaml);
    const error = expectFailure(exit);
    expect(error).toBeInstanceOf(RecipeManifestValidationError);
    if (error instanceof RecipeManifestValidationError) {
      expect(error.issues.some((issue) => issue.message.includes("--global"))).toBe(true);
    }
  });

  test("bun `add` with present-but-empty dependency categories is rejected at validate time", async () => {
    const yaml = `${baseHeader}postInit:
  - type: bun
    verb: add
    dependencies: []
    devDependencies: []
`;
    const exit = await runParse("test://bun-add-empty-arrays", yaml);
    const error = expectFailure(exit);
    expect(error).toBeInstanceOf(RecipeManifestValidationError);
    if (error instanceof RecipeManifestValidationError) {
      expect(error.issues.some((issue) => issue.message.includes("at least one dependency category"))).toBe(
        true,
      );
    }
  });

  test("bun `create` with an empty template is rejected at validate time", async () => {
    const yaml = `${baseHeader}postInit:
  - type: bun
    verb: create
    template: "   "
`;
    const exit = await runParse("test://bun-create-empty", yaml);
    const error = expectFailure(exit);
    expect(error).toBeInstanceOf(RecipeManifestValidationError);
    if (error instanceof RecipeManifestValidationError) {
      expect(error.issues.some((issue) => issue.message.includes("template must not be empty"))).toBe(true);
    }
  });

  test("bun `create` with a flag-like template is rejected at validate time", async () => {
    const yaml = `${baseHeader}postInit:
  - type: bun
    verb: create
    template: --help
`;
    const exit = await runParse("test://bun-create-flag", yaml);
    const error = expectFailure(exit);
    expect(error).toBeInstanceOf(RecipeManifestValidationError);
    if (error instanceof RecipeManifestValidationError) {
      expect(error.issues.some((issue) => issue.message.includes("must not begin"))).toBe(true);
    }
  });

  test("bun `run` with an empty script is rejected at validate time", async () => {
    const yaml = `${baseHeader}postInit:
  - type: bun
    verb: run
    script: ""
`;
    const exit = await runParse("test://bun-run-empty", yaml);
    const error = expectFailure(exit);
    expect(error).toBeInstanceOf(RecipeManifestValidationError);
    if (error instanceof RecipeManifestValidationError) {
      expect(error.issues.some((issue) => issue.message.includes("script must not be empty"))).toBe(true);
    }
  });

  test("bun `run` with a flag-like script is rejected at validate time", async () => {
    const yaml = `${baseHeader}postInit:
  - type: bun
    verb: run
    script: --watch
`;
    const exit = await runParse("test://bun-run-flag", yaml);
    const error = expectFailure(exit);
    expect(error).toBeInstanceOf(RecipeManifestValidationError);
    if (error instanceof RecipeManifestValidationError) {
      expect(error.issues.some((issue) => issue.message.includes("must not begin"))).toBe(true);
    }
  });

  test("bun `x` decodes with a package spec and argv", async () => {
    const yaml = `${baseHeader}postInit:
  - type: bun
    verb: x
    spec: prettier
    argv:
      - --write
      - .
`;
    const exit = await runParse("test://bun-x", yaml);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    const action = exit.value.postInit?.[0];
    expect(action?.type).toBe("bun");
    if (action?.type === "bun" && action.verb === "x") {
      expect(action.spec).toBe("prettier");
      expect(action.argv).toEqual(["--write", "."]);
    }
  });

  test("bun `x` decodes with just a spec (argv optional)", async () => {
    const yaml = `${baseHeader}postInit:
  - type: bun
    verb: x
    spec: "@astrojs/cli"
`;
    const exit = await runParse("test://bun-x-spec-only", yaml);
    expect(Exit.isSuccess(exit)).toBe(true);
    if (!Exit.isSuccess(exit)) return;
    const action = exit.value.postInit?.[0];
    if (action?.type === "bun" && action.verb === "x") {
      expect(action.spec).toBe("@astrojs/cli");
      expect(action.argv).toBeUndefined();
    }
  });

  test("bun `x` with an empty spec is rejected at validate time", async () => {
    const yaml = `${baseHeader}postInit:
  - type: bun
    verb: x
    spec: "   "
`;
    const exit = await runParse("test://bun-x-empty", yaml);
    const error = expectFailure(exit);
    expect(error).toBeInstanceOf(RecipeManifestValidationError);
    if (error instanceof RecipeManifestValidationError) {
      expect(error.issues.some((issue) => issue.message.includes("spec must not be empty"))).toBe(true);
    }
  });

  test("bun `x` with a flag-like spec is rejected at validate time", async () => {
    const yaml = `${baseHeader}postInit:
  - type: bun
    verb: x
    spec: --help
`;
    const exit = await runParse("test://bun-x-flag", yaml);
    const error = expectFailure(exit);
    expect(error).toBeInstanceOf(RecipeManifestValidationError);
    if (error instanceof RecipeManifestValidationError) {
      expect(error.issues.some((issue) => issue.message.includes("must not begin"))).toBe(true);
    }
  });

  test("bun `install` with a stray verb-specific field is rejected by strict decode", async () => {
    const yaml = `${baseHeader}postInit:
  - type: bun
    verb: install
    template: vite
`;
    const exit = await runParse("test://bun-install-excess", yaml);
    const error = expectFailure(exit);
    expect(error).toBeInstanceOf(RecipeManifestValidationError);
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
      expect(duplicate === undefined ? undefined : formatValidationIssueLine(duplicate)).toBe(
        'prompts: duplicate prompt name "appName".',
      );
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
    expect(manifest.postInit?.[0]?.type).toBe("message");
  });
});
