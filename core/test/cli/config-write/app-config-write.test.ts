import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LandofileWriteValidationError } from "@lando/sdk/errors";
import { Effect, Exit, type Layer, Schema } from "effect";

import {
  appConfigEdit,
  appConfigSet,
  appConfigUnset,
  appConfigValidate,
  renderAppConfigResult,
} from "../../../src/cli/commands/app-config.ts";
import type { EditorRunner } from "../../../src/recipes/prompts/editor-command.ts";
import { appConfigWriteTestLayer } from "../../_support/landofile-layer.ts";

let dir = "";
const landofilePath = (): string => join(dir, ".lando.yml");

const seed = (content: string): Promise<void> => writeFile(landofilePath(), content, "utf8");
const readLandofile = (): Promise<string> => readFile(landofilePath(), "utf8");
const run = <A, E>(
  effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof appConfigWriteTestLayer>>>,
): Promise<A> => Effect.runPromise(effect.pipe(Effect.provide(appConfigWriteTestLayer(dir))));
const runExit = <A, E>(
  effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof appConfigWriteTestLayer>>>,
) => Effect.runPromiseExit(effect.pipe(Effect.provide(appConfigWriteTestLayer(dir))));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lando-appcfg-"));
  await seed("name: myapp\nruntime: 4\n");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("app config set", () => {
  test.each(["set", "unset"] as const)("keeps comments through app config %s", async (verb) => {
    // Given
    await seed("# app\nname: myapp\nruntime: 4\nrouter: # ports\n  httpPort: 8080 # chosen\n# tail\n");
    // When
    if (verb === "set") await run(appConfigSet({ key: "router.httpPort", value: "8081", cwd: dir }));
    else await run(appConfigUnset({ key: "router.httpPort", cwd: dir }));
    // Then
    const saved = await readLandofile();
    expect(saved).toContain("# app");
    expect(saved).toContain("# ports");
    expect(saved).toContain("# tail");
    if (verb === "set") {
      expect(saved).toContain("httpPort: 8081 # chosen");
      expect(Bun.YAML.parse(saved)).toMatchObject({ router: { httpPort: 8081 } });
    } else {
      expect(Bun.YAML.parse(saved)).toMatchObject({ router: {} });
    }
  });

  test.each([false, true])("edits one field of a route list entry in place (dryRun=%s)", async (dryRun) => {
    // Given
    const source =
      "name: myapp\nruntime: 4\nservices:\n  web:\n    image: nginx\n    routes:\n      - hostname: web.lndo.site # main\n        # api\n        pathPrefix: /v1\n      - other.lndo.site\n";
    await seed(source);
    // When
    const result = await run(
      appConfigSet({ key: "services.web.routes[0].pathPrefix", value: "/api", cwd: dir, dryRun }),
    );
    // Then
    expect(result.value).toBe("/api");
    expect(await readLandofile()).toBe(
      dryRun ? source : source.replace("pathPrefix: /v1", "pathPrefix: /api"),
    );
    if (dryRun) return;
    await run(appConfigUnset({ key: "services.web.routes[0].pathPrefix", cwd: dir }));
    const afterUnset = await readLandofile();
    expect(afterUnset).toContain("hostname: web.lndo.site # main");
    expect(afterUnset).not.toContain("pathPrefix");
    expect(Bun.YAML.parse(afterUnset)).toMatchObject({
      services: { web: { routes: [{ hostname: "web.lndo.site" }, "other.lndo.site"] } },
    });
  });

  test("appends a scheduled job with [+] after the last entry", async () => {
    // Given
    const source =
      'name: myapp\nruntime: 4\nservices:\n  web:\n    image: nginx\n    schedule:\n      - name: heartbeat # keep\n        every: "@every 5m"\n        run: echo heartbeat\n# tail\n';
    await seed(source);
    // When
    const result = await run(
      appConfigSet({
        key: "services.web.schedule[+]",
        value: "{name: report, every: '@every 1h', run: echo report}",
        type: "yaml",
        cwd: dir,
      }),
    );
    // Then
    expect(result).toMatchObject({ key: "services.web.schedule[+]", changed: true });
    const saved = await readLandofile();
    expect(saved).toContain("name: heartbeat # keep");
    expect(saved).toContain("# tail");
    expect(Bun.YAML.parse(saved)).toMatchObject({
      services: {
        web: {
          schedule: [
            { name: "heartbeat", every: "@every 5m", run: "echo heartbeat" },
            { name: "report", every: "@every 1h", run: "echo report" },
          ],
        },
      },
    });
  });

  test("refuses an index past the end of a list without writing", async () => {
    // Given
    const source =
      "name: myapp\nruntime: 4\nservices:\n  web:\n    image: nginx\n    command:\n      - one\n";
    await seed(source);
    // When
    const error = await run(
      Effect.flip(appConfigSet({ key: "services.web.command[2]", value: "three", cwd: dir })),
    );
    // Then
    expect(error).toMatchObject({
      _tag: "LandofileWriteValidationError",
      issues: [{ reason: "index-past-end", path: ["services", "web", "command", 2] }],
    });
    expect(await readLandofile()).toBe(source);
  });

  test("a refusal names its reason, where it stopped, and a suggestion without writing", async () => {
    // Given
    const source = "name: myapp\nruntime: 4\nx-base: &base\n  token: secret\nx-copy: *base\n";
    await seed(source);
    // When
    const error = await run(Effect.flip(appConfigSet({ key: "x-copy.token", value: "next", cwd: dir })));
    // Then
    expect(error).toMatchObject({
      _tag: "LandofileWriteValidationError",
      path: "x-copy.token",
      issues: [
        {
          reason: "anchor-or-alias",
          path: ["x-copy"],
          suggestion: expect.stringContaining("lando app:config"),
        },
      ],
      remediation: expect.stringContaining("lando app:config edit"),
    });
    expect(await readLandofile()).toBe(source);
  });

  test.each([false, true])("refuses unsafe authored edits without writing (dryRun=%s)", async (dryRun) => {
    // Given
    const source = "# keep\nname: myapp\nruntime: 4\nx-tag: !reset\n";
    await seed(source);
    // When
    const result = await runExit(appConfigSet({ key: "x-tag", value: "next", cwd: dir, dryRun }));
    // Then
    expect(Exit.isFailure(result)).toBe(true);
    expect(await readLandofile()).toBe(source);
  });

  test("infers a number when type is omitted", async () => {
    // Given
    await seed("name: myapp\nruntime: 4\n");
    // When
    const result = await run(appConfigSet({ key: "router.httpPort", value: "8080", cwd: dir }));
    // Then
    expect(result.value).toBe(8080);
    expect(Bun.YAML.parse(await readLandofile())).toMatchObject({ router: { httpPort: 8080 } });
  });

  test("writes a scalar and reports changed (S1 happy path)", async () => {
    const result = await run(
      appConfigSet({ subcommand: "set", key: "services.web.type", value: "php:8.3", cwd: dir }),
    );
    expect(result.subcommand).toBe("set");
    expect(result.changed).toBe(true);
    const onDisk = await readLandofile();
    expect(onDisk).toContain("php:8.3");
    expect(onDisk).toContain("web");
  });

  test("--dry-run leaves the file untouched (S1 dry-run)", async () => {
    const before = await readLandofile();
    const result = await run(
      appConfigSet({ subcommand: "set", key: "services.web.type", value: "php", cwd: dir, dryRun: true }),
    );
    expect(result.dryRun).toBe(true);
    expect(await readLandofile()).toBe(before);
  });

  test("--path is honored when no positional key is given", async () => {
    const result = await run(
      appConfigSet({ subcommand: "set", path: "services.web.type", value: "php:8.3", cwd: dir }),
    );
    expect(result.key).toBe("services.web.type");
    expect(await readLandofile()).toContain("php:8.3");
  });

  test("--type json parses structured values", async () => {
    await run(
      appConfigSet({
        subcommand: "set",
        key: "services.web.environment",
        value: '{"APP_ENV":"prod"}',
        type: "json",
        cwd: dir,
      }),
    );
    expect(await readLandofile()).toContain("APP_ENV");
  });
});

describe("app config entries selected by a field", () => {
  const scheduled =
    'name: myapp\nruntime: 4\nservices:\n  web:\n    image: nginx\n    schedule:\n      - name: heartbeat\n        every: "@every 5m"\n        run: echo heartbeat\n      - name: report # nightly\n        every: "@every 1h"\n        run: echo report\n        overlap: skip\n';

  test("set changes one field of the named job", async () => {
    // Given
    await seed(scheduled);
    // When
    const result = await run(
      appConfigSet({ key: "services.web.schedule[name=report].every", value: "@every 2h", cwd: dir }),
    );
    // Then
    expect(result).toMatchObject({ key: "services.web.schedule[name=report].every", changed: true });
    expect(await readLandofile()).toBe(scheduled.replace('"@every 1h"', '"@every 2h"'));
  });

  test("unset removes one field of the named job", async () => {
    // Given
    await seed(scheduled);
    // When
    const result = await run(appConfigUnset({ key: "services.web.schedule[name=report].overlap", cwd: dir }));
    // Then
    expect(result).toMatchObject({ changed: true });
    expect(await readLandofile()).toBe(scheduled.replace("        overlap: skip\n", ""));
  });

  test("refuses a name two jobs share with every matching index, without writing", async () => {
    // Given
    const twins = scheduled.replace("name: heartbeat", "name: report");
    await seed(twins);
    // When
    const error = await run(
      Effect.flip(
        appConfigSet({ key: "services.web.schedule[name=report].every", value: "@every 2h", cwd: dir }),
      ),
    );
    // Then
    if (!(error instanceof LandofileWriteValidationError)) throw error;
    expect(Schema.encodeSync(LandofileWriteValidationError)(error)).toEqual({
      _tag: "LandofileWriteValidationError",
      message:
        '`services.web.schedule[name=report].every` matches 2 entries of `services.web.schedule` whose `name` is "report".',
      file: landofilePath(),
      path: "services.web.schedule[name=report].every",
      issues: [
        {
          path: ["services", "web", "schedule"],
          message: "Entries 0, 1 all have this `name`.",
          suggestion: "Select one by index, for example `services.web.schedule[0]`.",
          reason: "ambiguous-selector",
        },
      ],
      remediation:
        "Address one entry by index (`services.web.schedule[0]`, `services.web.schedule[1]`), or give the entries distinct `name` values.",
    });
    expect(await readLandofile()).toBe(twins);
  });

  test("set refuses a name no job has instead of creating one; unset is a no-op", async () => {
    // Given
    await seed(scheduled);
    // When
    const error = await run(
      Effect.flip(
        appConfigSet({ key: "services.web.schedule[name=nightly].every", value: "@daily", cwd: dir }),
      ),
    );
    const unset = await run(appConfigUnset({ key: "services.web.schedule[name=nightly]", cwd: dir }));
    // Then
    expect(error).toMatchObject({
      issues: [
        {
          reason: "no-match",
          suggestion: 'Append one with `services.web.schedule[+]` whose `name` is "nightly".',
        },
      ],
    });
    expect(unset).toMatchObject({ changed: false });
    expect(await readLandofile()).toBe(scheduled);
  });
});

describe("app config unset", () => {
  test("removes a key (S2)", async () => {
    await run(appConfigSet({ subcommand: "set", key: "services.web.type", value: "phpvalue", cwd: dir }));
    const result = await run(appConfigUnset({ subcommand: "unset", key: "services.web.type", cwd: dir }));
    expect(result.changed).toBe(true);
    expect(await readLandofile()).not.toContain("phpvalue");
  });

  test("missing key is a no-op change:false", async () => {
    const result = await run(appConfigUnset({ subcommand: "unset", key: "recipe", cwd: dir }));
    expect(result.changed).toBe(false);
  });

  test("--path is honored when no positional key is given", async () => {
    await run(appConfigSet({ subcommand: "set", key: "services.web.type", value: "phpvalue", cwd: dir }));
    const result = await run(appConfigUnset({ subcommand: "unset", path: "services.web.type", cwd: dir }));
    expect(result.changed).toBe(true);
    expect(await readLandofile()).not.toContain("phpvalue");
  });
});

describe("app config canonical write target", () => {
  test("set creates canonical YAML and leaves noncanonical YAML and TypeScript layers byte-identical", async () => {
    await rm(landofilePath(), { force: true });
    const layers = [
      [".lando.base.ts", 'export default { name: "base" };\n'],
      [".lando.dist.yml", "name: dist\nruntime: 4\n"],
      [".lando.local.ts", 'export default { recipe: "node" };\n'],
      [".lando.user.yml", "x-user: true\n"],
    ] as const;
    for (const [file, content] of layers) await writeFile(join(dir, file), content, "utf8");

    const result = await run(appConfigSet({ subcommand: "set", key: "name", value: "canonical", cwd: dir }));

    expect(result.filePath).toBe(landofilePath());
    expect(await readLandofile()).toContain("name: canonical");
    for (const [file, content] of layers) expect(await readFile(join(dir, file), "utf8")).toBe(content);
  });

  test("unset does not create canonical YAML or mutate a discovered dist layer when the key is absent", async () => {
    await rm(landofilePath(), { force: true });
    const distPath = join(dir, ".lando.dist.yml");
    const distContent = "name: dist\nruntime: 4\n";
    await writeFile(distPath, distContent, "utf8");

    const result = await run(appConfigUnset({ subcommand: "unset", key: "recipe", cwd: dir }));

    expect(result).toMatchObject({ filePath: landofilePath(), changed: false });
    expect(await Bun.file(landofilePath()).exists()).toBe(false);
    expect(await readFile(distPath, "utf8")).toBe(distContent);
  });

  test("edit creates canonical YAML without mutating the discovered dist layer", async () => {
    await rm(landofilePath(), { force: true });
    const distPath = join(dir, ".lando.dist.yml");
    const distContent = "name: dist\nruntime: 4\n";
    await writeFile(distPath, distContent, "utf8");

    const result = await run(
      appConfigEdit({
        subcommand: "edit",
        cwd: dir,
        editorRunner: async () => ({ kind: "edited", content: "name: canonical\nruntime: 4\n" }),
      }),
    );

    expect(result.filePath).toBe(landofilePath());
    expect(await readLandofile()).toContain("name: canonical");
    expect(await readFile(distPath, "utf8")).toBe(distContent);
  });

  test("set rejects a canonical TypeScript Landofile", async () => {
    await rm(landofilePath(), { force: true });
    await writeFile(join(dir, ".lando.ts"), 'export default { name: "typescript" };\n', "utf8");

    const exit = await runExit(appConfigSet({ subcommand: "set", key: "name", value: "changed", cwd: dir }));

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) expect(exit.cause.toString()).toContain("NotImplementedError");
  });
});

describe("app config reject (S3) leaves file untouched", () => {
  test("malformed path fails with LandofileWriteValidationError", async () => {
    const before = await readLandofile();
    const exit = await runExit(appConfigSet({ subcommand: "set", key: "", value: "x", cwd: dir }));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const err = exit.cause.toString();
      expect(err).toContain("LandofileWriteValidationError");
    }
    expect(await readLandofile()).toBe(before);
  });

  test("schema-violating value aborts the write, file unchanged", async () => {
    await seed("name: myapp\nruntime: 4\n");
    const before = await readLandofile();
    const exit = await runExit(
      appConfigSet({ subcommand: "set", key: "runtime", value: "not-a-number", type: "string", cwd: dir }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(await readLandofile()).toBe(before);
  });

  test("serializer rejections fail with LandofileWriteValidationError, file unchanged", async () => {
    const before = await readLandofile();
    const exit = await runExit(
      appConfigSet({
        subcommand: "set",
        key: "services.web.environment",
        value: '{"bad key":"x"}',
        type: "json",
        cwd: dir,
      }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) expect(exit.cause.toString()).toContain("LandofileWriteValidationError");
    expect(await readLandofile()).toBe(before);
  });

  test("no Landofile in scope fails with remediation", async () => {
    await rm(landofilePath(), { force: true });
    const exit = await runExit(appConfigSet({ subcommand: "set", key: "a", value: "b", cwd: dir }));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) expect(exit.cause.toString()).toContain("LandofileNotFoundError");
  });
});

describe("app config validate (S5)", () => {
  test("valid file returns valid:true", async () => {
    const result = await run(appConfigValidate({ subcommand: "validate", cwd: dir }));
    expect(result.valid).toBe(true);
    expect(result.issues).toEqual([]);
  });

  test("invalid file fails with issues + remediation", async () => {
    await seed("name: myapp\nruntime: 4\nbogusTopLevel: nope\n");
    const exit = await runExit(appConfigValidate({ subcommand: "validate", cwd: dir }));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) expect(exit.cause.toString()).toContain("LandofileWriteValidationError");
  });

  test("validates the full layered Landofile", async () => {
    await writeFile(join(dir, ".lando.local.yml"), "bogusTopLevel: nope\n", "utf8");

    const exit = await runExit(appConfigValidate({ subcommand: "validate", cwd: dir }));

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) expect(exit.cause.toString()).toContain("LandofileWriteValidationError");
  });
});

describe("app config write verbs reject templated Landofiles", () => {
  test("set fails with NotImplementedError and leaves the file untouched", async () => {
    await seed("template: none\nname: myapp\nruntime: 4\n");
    const before = await readLandofile();
    const exit = await runExit(
      appConfigSet({ subcommand: "set", key: "services.web.type", value: "php:8.3", cwd: dir }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) expect(exit.cause.toString()).toContain("NotImplementedError");
    expect(await readLandofile()).toBe(before);
  });

  test("unset fails with NotImplementedError and leaves the file untouched", async () => {
    await seed("template: none\nname: myapp\nruntime: 4\n");
    const before = await readLandofile();
    const exit = await runExit(appConfigUnset({ subcommand: "unset", key: "name", cwd: dir }));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) expect(exit.cause.toString()).toContain("NotImplementedError");
    expect(await readLandofile()).toBe(before);
  });

  test("validate still renders and validates a templated Landofile (read-only)", async () => {
    await seed("template: none\nname: myapp\nruntime: 4\n");
    const result = await run(appConfigValidate({ subcommand: "validate", cwd: dir }));
    expect(result.valid).toBe(true);
  });
});

describe("app config edit (S7) via injected editor seam", () => {
  const editorRunner =
    (transform: (content: string) => string): EditorRunner =>
    async ({ content }) => ({ kind: "edited", content: transform(content) });

  test("saves the edited buffer when valid", async () => {
    const result = await run(
      appConfigEdit({
        subcommand: "edit",
        cwd: dir,
        editorRunner: editorRunner((c) => `${c}services:\n  web:\n    type: php\n`),
      }),
    );
    expect(result.changed).toBe(true);
    expect(await readLandofile()).toContain("php");
  });

  test("--dry-run validates the buffer, leaves the file untouched, and reports a dry run", async () => {
    // Given
    const before = await readLandofile();
    // When
    const result = await run(
      appConfigEdit({
        subcommand: "edit",
        cwd: dir,
        dryRun: true,
        editorRunner: editorRunner((c) => `${c}services:\n  web:\n    type: php\n`),
      }),
    );
    // Then
    expect(result).toMatchObject({ subcommand: "edit", dryRun: true, changed: true, valid: true });
    expect(await readLandofile()).toBe(before);
    expect(renderAppConfigResult(result)).toBe(`${landofilePath()}: would save edited Landofile (dry run).`);
  });

  test("rejects an edit that fails validation, file untouched", async () => {
    const before = await readLandofile();
    const exit = await runExit(
      appConfigEdit({
        subcommand: "edit",
        cwd: dir,
        editorRunner: editorRunner(() => "name: myapp\nruntime: 4\nbogusTopLevel: nope\n"),
      }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(await readLandofile()).toBe(before);
  });

  test("no-editor fails with remediation", async () => {
    const exit = await runExit(
      appConfigEdit({ subcommand: "edit", cwd: dir, editorRunner: async () => ({ kind: "no-editor" }) }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) expect(exit.cause.toString()).toContain("editor");
  });

  test("saves a templated Landofile without rejecting the synthetic `template:` key", async () => {
    await seed("template: none\nname: myapp\nruntime: 4\n");
    const result = await run(
      appConfigEdit({
        subcommand: "edit",
        cwd: dir,
        editorRunner: editorRunner((c) => `${c}services:\n  web:\n    type: php\n`),
      }),
    );
    expect(result.changed).toBe(true);
    const onDisk = await readLandofile();
    expect(onDisk).toContain("template: none");
    expect(onDisk).toContain("php");
  });
});
