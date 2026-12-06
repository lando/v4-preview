import { describe, expect, test } from "bun:test";
import { mysqlFamilyToolArgv } from "@lando/sdk/database-creds";
import { LandofileShape } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { Schema } from "effect";
import {
  compileAppCommands,
  compileBunShellScriptCommands,
  compileToolingCommands,
} from "../../src/cache/command-compiler.ts";
import { fixtureProvenance } from "../provenance-support.ts";

const landofile = (tooling: LandofileShape["tooling"]): LandofileShape => ({
  name: "myapp",
  ...(tooling === undefined ? {} : { tooling }),
});
const redact = createRedactor("secrets").redactString;
const context = { sourcePath: "command-compiler test" };

describe("compileToolingCommands", () => {
  test.each(
    [
      [],
      Array.from({ length: 1001 }, () => ({ cmd: "echo hi" })),
      Array.from({ length: 33 }, (_, index) => ({ cmd: "echo hi", service: `service${index}` })),
    ].map((cmds) => ({ cmds })),
  )("keeps tasks outside summary bounds routable without retaining partial metadata %#", ({ cmds }) => {
    const [entry] = compileToolingCommands(landofile({ check: { cmds } }), redact, context);
    expect(entry?.id).toBe("app:check");
    expect(entry).not.toHaveProperty("runs");
  });
  test.each([
    ["composer install", "composer"],
    ["FOO=1 npm run build", "npm"],
    ["A=1 B=2 bin/test", "bin/test"],
    ["./bin/test", "./bin/test"],
    [["php", "-r", "echo 'hi';"], "php"],
    [["./bin/test", "run"], "./bin/test"],
    [["{{ vars.tool }}", "run"], undefined],
    ["a && b", undefined],
    ["a | b", undefined],
    ["a; b", undefined],
    ["a\nb", undefined],
    ["echo 'hi'", "echo"],
    ['echo "hi"', "echo"],
    ['node -e "console.log(process.version)"', "node"],
    ['FOO="a b" npm run build', "npm"],
    ['echo "a | b; c"', "echo"],
    ["echo 'unterminated", undefined],
    ['echo "$(x)"', undefined],
    ["echo `x`", undefined],
    ["a\\ b", undefined],
    ['"quoted" arg', undefined],
    ["{{ vars.x }}", undefined],
    ["echo $(x)", undefined],
    ["x".repeat(65), undefined],
    // Only a wrapper task presents a shell's `$0` name; any other script may run anything.
    [["sh", "-c", "rm -rf /tmp/x", "ls"], "sh"],
    [["sh", "script.sh"], "sh"],
  ] as const)("extracts only a conservative program for %j", (cmd, program) => {
    const [entry] = compileToolingCommands(landofile({ check: { cmd, service: ":host" } }), redact, context);
    expect(entry?.runs).toEqual({
      kind: "commands",
      steps: 1,
      targets: [{ kind: "host" }],
      ...(program === undefined ? {} : { program }),
    });
  });
  test.each([
    // A shell wrapper presents the `$0` name it declares, as the MariaDB and MongoDB clients do.
    [mysqlFamilyToolArgv("mariadb", "client", ["-h", "127.0.0.1"]), "mariadb"],
    [["sh", "-c", 'exec mongosh "$@"', "mongosh", "--quiet"], "mongosh"],
    [["bash", "-ec", "true"], undefined],
    [["sh", "script.sh"], "sh"],
  ] as const)("a wrapper task presents the program of %j", (cmd, program) => {
    const [entry] = compileToolingCommands(
      landofile({ check: { cmd, service: ":host", wrapper: true } }),
      redact,
      context,
    );
    expect(entry?.runs).toEqual({
      kind: "commands",
      steps: 1,
      targets: [{ kind: "host" }],
      ...(program === undefined ? {} : { program }),
    });
  });

  test("summarizes effective task steps with distinct targets in authored order", () => {
    const [entry] = compileToolingCommands(landofile(undefined), redact, {
      ...context,
      effectiveTooling: {
        contributed: {
          cmds: [
            { cmd: "a", service: "web" },
            { cmd: "b", service: ":host" },
            { cmd: "c", service: "web" },
            { cmd: "d", service: ":service" },
            { cmd: "e", service: "{{ flags.target }}" },
            "f",
          ],
          flags: { service: {} },
        },
      },
    });
    expect(entry?.runs).toEqual({
      kind: "commands",
      steps: 6,
      targets: [
        { kind: "service", name: "web" },
        { kind: "host" },
        { kind: "flag", flag: "service" },
        { kind: "dynamic" },
        { kind: "primary" },
      ],
    });
  });
  test("indexes only resolved forwarding decisions as literal true", () => {
    // Given
    const source = landofile({
      auto: { cmd: "wp" },
      compound: { cmd: "cd web && drush" },
      explicit: { cmd: "cd web && drush", wrapper: true },
      owned: { cmd: "wp", wrapper: false },
    });
    // When
    const entries = compileToolingCommands(source, redact, context);
    // Then
    expect(entries.map(({ id, wrapper }) => [id, wrapper])).toEqual([
      ["app:auto", undefined],
      ["app:compound", undefined],
      ["app:explicit", true],
      ["app:owned", undefined],
    ]);
    for (const entry of entries.filter((entry) => entry.id !== "app:explicit"))
      expect(entry).not.toHaveProperty("wrapper");
  });
  test.each([false, { cmd: "echo retired", disabled: true }])(
    "indexes disabled task %j as hidden so the router can refuse it",
    (task) => {
      // Given
      const source = Schema.decodeUnknownSync(LandofileShape)({ tooling: { retired: task } });
      // When
      const entries = compileAppCommands(source, [], { redact, ...context });
      // Then
      expect(entries).toMatchObject([
        {
          id: "app:retired",
          summary: "",
          _tag: "Disabled",
          visibility: "public",
          sourceKind: "tooling",
        },
      ]);
    },
  );

  test("preserves normalized flag metadata and ordered args when input is declared", () => {
    // Given
    const source = landofile({
      greet: {
        cmd: "echo hello",
        flags: {
          name: { alias: "n", default: "world" },
          loud: { boolean: true },
          format: { choices: ["text", "json"], required: true },
        },
        args: {
          suffix: { order: 1, default: "done" },
          target: { order: 0, choices: ["dev", "prod"], required: true },
        },
      },
    });
    // When
    const [entry] = compileToolingCommands(source, redact, context);
    // Then
    expect(entry?.input).toMatchObject({
      flags: [
        { name: "name", alias: "n", default: "world", boolean: false, required: false },
        { name: "loud", boolean: true, required: false },
        { name: "format", choices: ["text", "json"], boolean: false, required: true },
      ],
      args: [
        { name: "target", order: 0, choices: ["dev", "prod"], required: true },
        { name: "suffix", order: 1, default: "done", required: false },
      ],
    });
  });

  test("publishes an explicit empty declaration when neither flags nor args are declared", () => {
    // Given
    const source = landofile({ plain: { cmd: "echo plain" } });
    // When
    const [entry] = compileToolingCommands(source, redact, context);
    // Then
    expect(entry?.input).toMatchObject({
      flags: [],
      args: [],
      acceptsArguments: true,
      revision: expect.any(String),
    });
  });

  test.each([":host", ":target"])("omits a literal service when service is %s", (service) => {
    // Given
    const source = landofile({ run: { cmd: "echo run", service, flags: { target: {} } } });
    // When
    const [entry] = compileToolingCommands(source, redact, context);
    // Then
    expect(entry).not.toHaveProperty("service");
  });

  test("retains a literal service when service is web", () => {
    // Given
    const source = landofile({ run: { cmd: "echo run", service: "web" } });
    // When
    const [entry] = compileToolingCommands(source, redact, context);
    // Then
    expect(entry?.service).toBe("web");
  });

  test("retains a compile error when a task has conflicting input metadata", () => {
    // Given
    const source = landofile({ invalid: { cmd: "echo", flags: { name: { required: true, default: "x" } } } });
    // When / Then
    expect(compileAppCommands(source, [], { redact, ...context })).toMatchObject([
      { id: "app:invalid", _tag: "Unavailable", diagnostic: { _tag: "ToolingCompileError" } },
    ]);
  });

  test("returns an empty list when the Landofile has no tooling section", () => {
    expect(compileToolingCommands(landofile(undefined), redact, context)).toEqual([]);
  });

  test("maps tooling.<name> entries to app:<name> command index entries sorted by id", () => {
    const entries = compileToolingCommands(
      landofile({
        zoo: { service: "appserver", description: "Z thing", cmd: "z" },
        composer: { service: "appserver", description: "Run Composer", cmd: "composer" },
        test: { service: "appserver", summary: "Tests", cmds: ["composer install", "phpunit"] },
      }),
      redact,
      context,
    );

    expect(entries).toMatchObject([
      {
        id: "app:composer",
        summary: "Run Composer",
        _tag: "Ready",
        visibility: "public",
        service: "appserver",
      },
      { id: "app:test", summary: "Tests", _tag: "Ready", visibility: "public", service: "appserver" },
      { id: "app:zoo", summary: "Z thing", _tag: "Ready", visibility: "public", service: "appserver" },
    ]);
  });

  test("sorts app command cache entries by ordinal code point order", () => {
    // Given
    const source = landofile({ alpha: { cmd: "a" }, Zulu: { cmd: "z" } });

    // When
    const entries = compileAppCommands(source, [], { redact, ...context });

    // Then
    expect(entries.map((entry) => entry.id)).toEqual(["app:Zulu", "app:alpha"]);
  });

  test("prefers description over summary and falls back to an empty string", () => {
    const entries = compileToolingCommands(
      landofile({
        composer: { service: "appserver", description: "desc", summary: "ignored", cmd: "x" },
        build: { service: "appserver", summary: "summary only", cmd: "x" },
        plain: { service: "appserver", cmd: "x" },
      }),
      redact,
      context,
    );
    const byId = (id: string) => entries.find((entry) => entry.id === id);
    expect(byId("app:composer")?.summary).toBe("desc");
    expect(byId("app:build")?.summary).toBe("summary only");
    expect(byId("app:plain")?.summary).toBe("");
  });

  test("omits the service field when the tooling task has no service binding", () => {
    const [entry] = compileToolingCommands(landofile({ build: { cmd: "make" } }), redact, context);
    expect(entry).toMatchObject({ id: "app:build", summary: "", _tag: "Ready", visibility: "public" });
    expect(entry).not.toHaveProperty("service");
  });

  test("hides tasks contributed by an internal tooling include", () => {
    // Given a resolved Landofile whose docs include was marked internal
    const resolved = landofile({ "docs:build": { cmd: "bun run build" }, build: { cmd: "make" } });

    // When
    const entries = compileToolingCommands(resolved, redact, {
      ...context,
      provenance: fixtureProvenance({ internalToolingTasks: ["docs:build"] }),
    });

    // Then only the included tasks are hidden
    expect(entries.find((entry) => entry.id === "app:docs:build")?.visibility).toBe("internal");
    expect(entries.find((entry) => entry.id === "app:docs:build")).not.toHaveProperty("disabled");
    expect(entries.find((entry) => entry.id === "app:build")?.visibility).toBe("public");
  });
});

describe("compileBunShellScriptCommands", () => {
  test("marks script-backed entries so cached routing can avoid app bootstrap", () => {
    // Given
    const scripts = [
      {
        id: "app:quality",
        name: "quality",
        path: "/workspace/.lando/scripts/quality.bun.sh",
        relativePath: "quality.bun.sh",
        service: ":host",
        summary: "Run quality checks",
        frontMatter: {},
      },
    ];

    // When
    const entries = compileBunShellScriptCommands(scripts);

    // Then
    expect(entries[0]).not.toHaveProperty("wrapper");
    expect(entries).toMatchObject([
      {
        id: "app:quality",
        summary: "Run quality checks",
        _tag: "Ready",
        visibility: "public",
        service: ":host",
        sourceKind: "bun-script",
        runs: { kind: "script", path: ".lando/scripts/quality.bun.sh" },
      },
    ]);
  });

  test("keeps tooling precedence when a script has the same command id", () => {
    // Given
    const source = landofile({ quality: { cmd: "tooling", description: "Tooling wins" } });
    const scripts = [
      {
        id: "app:quality",
        name: "quality",
        path: "/app/quality.bun.sh",
        relativePath: "quality.bun.sh",
        service: ":host",
        summary: "Script",
        frontMatter: {},
      },
    ];
    // When
    const entries = compileAppCommands(source, scripts, { redact, ...context });
    // Then
    expect(entries).toMatchObject([
      { id: "app:quality", summary: "Tooling wins", _tag: "Ready", visibility: "public" },
    ]);
  });
});
