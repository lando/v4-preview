import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { withGlobalMutation } from "@lando/engine/global-app/placement";
import { PluginRegistry } from "@lando/sdk/services";
import { Effect, Exit } from "effect";
import {
  globalConfigEdit,
  globalConfigSet,
  globalConfigUnset,
  globalConfigValidate,
} from "../../../src/cli/commands/meta/global-config.ts";
import type { EditorRunner } from "../../../src/recipes/prompts/editor-command.ts";
import { type GlobalConfigTestServices, globalConfigLayer } from "../../_support/global-config-layer.ts";
import { approvedTypeScriptFixtureLayer } from "../../_support/project-approval.ts";

let dir = "";
const filePath = (): string => join(dir, ".lando.yml");
const seed = (content: string): Promise<void> => writeFile(filePath(), content, "utf8");
const readFileText = (): Promise<string> => readFile(filePath(), "utf8");

const run = <A, E>(effect: Effect.Effect<A, E, GlobalConfigTestServices>): Promise<A> =>
  Effect.runPromise(effect.pipe(Effect.provide(globalConfigLayer(dir))));
const runExit = <A, E>(effect: Effect.Effect<A, E, GlobalConfigTestServices>) =>
  run(effect.pipe(Effect.exit));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "lando-gcfg-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("meta global config set", () => {
  test("fails fatally on a broken sibling without writing the candidate", async () => {
    await seed("name: global\nruntime: 4\n");
    const before = await readFileText();
    const sibling = join(dir, ".lando.local.yml");
    await writeFile(sibling, ":\n  - invalid\n::::\n");
    const result = await run(
      globalConfigSet({ key: "router.httpPort", value: "8080" }, filePath()).pipe(Effect.result),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "LandofileParseError", filePath: sibling },
    });
    expect(await readFileText()).toBe(before);
  });

  test("validates and sets with a TypeScript local layer", async () => {
    await seed("runtime: 4\n");
    await writeFile(
      join(dir, ".lando.local.ts"),
      'export default { services: { web: { image: "nginx:alpine" } } };\n',
    );
    const approve = approvedTypeScriptFixtureLayer(dir);
    expect((await run(globalConfigValidate(filePath()).pipe(Effect.provide(approve)))).valid).toBe(true);
    const result = await run(
      globalConfigSet({ key: "router.httpPort", value: "8080" }, filePath()).pipe(Effect.provide(approve)),
    );
    expect(result.value).toBe(8080);
    expect(Bun.YAML.parse(await readFileText())).toMatchObject({ router: { httpPort: 8080 } });
  });

  test.each(["set", "unset", "edit"] as const)(
    "refuses %s for canonical TypeScript without seeding YAML",
    async (verb) => {
      await writeFile(join(dir, ".lando.ts"), 'export default { name: "other", runtime: 4 };\n');
      const operation =
        verb === "set"
          ? globalConfigSet({ key: "name", value: "other" }, filePath())
          : verb === "unset"
            ? globalConfigUnset({ key: "name" }, filePath())
            : globalConfigEdit(
                {
                  editorRunner: async () => {
                    throw new Error("Editor must not run");
                  },
                },
                filePath(),
              );
      const result = await run(operation.pipe(Effect.result));
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "NotImplementedError", commandId: "global:config" },
      });
      expect(existsSync(filePath())).toBe(false);
    },
  );

  test("validates a canonical TypeScript Landofile", async () => {
    await writeFile(join(dir, ".lando.ts"), 'export default { name: "other", runtime: 4 };\n');
    const validation = globalConfigValidate(filePath());
    expect(await run(Effect.flip(validation))).toMatchObject({ _tag: "HostApprovalRequiredError" });
    expect((await run(validation.pipe(Effect.provide(approvedTypeScriptFixtureLayer(dir))))).valid).toBe(
      true,
    );
  });
  test.each(["set", "unset"] as const)("keeps comments through global config %s", async (verb) => {
    // Given
    await seed("# global\nname: global\nruntime: 4\nrouter: # ports\n  httpPort: 8080 # chosen\n# tail\n");
    // When
    await run(
      verb === "set"
        ? globalConfigSet({ key: "router.httpPort", value: "8081" }, filePath())
        : globalConfigUnset({ key: "router.httpPort" }, filePath()),
    );
    // Then
    expect(await readFileText()).toBe(
      verb === "set"
        ? "# global\nname: global\nruntime: 4\nrouter: # ports\n  httpPort: 8081 # chosen\n# tail\n"
        : "# global\nname: global\nruntime: 4\nrouter: {} # ports\n# tail\n",
    );
  });

  test("infers a number when type is omitted", async () => {
    // Given
    await seed("name: global\nruntime: 4\n");
    // When
    const result = await run(globalConfigSet({ key: "router.httpPort", value: "8080" }, filePath()));
    // Then
    expect(result.value).toBe(8080);
    expect(Bun.YAML.parse(await readFileText())).toMatchObject({ router: { httpPort: 8080 } });
  });

  test("creates and writes the user Landofile from scratch", async () => {
    const result = await run(
      globalConfigSet(
        {
          subcommand: "set",
          key: "services.web.type",
          value: "php",
        },
        filePath(),
      ),
    );
    expect(result.subcommand).toBe("set");
    expect(result.changed).toBe(true);
    expect(await readFileText()).toContain("php");
  });

  test("--path is honored when no positional key is given", async () => {
    const result = await run(
      globalConfigSet({ subcommand: "set", path: "services.web.type", value: "php" }, filePath()),
    );
    expect(result.key).toBe("services.web.type");
    expect(await readFileText()).toContain("php");
  });

  test("--dry-run does not create the file", async () => {
    await run(
      globalConfigSet(
        {
          subcommand: "set",
          key: "services.web.type",
          value: "php",
          dryRun: true,
        },
        filePath(),
      ),
    );
    expect(existsSync(filePath())).toBe(false);
  });

  test("schema violation is rejected, existing file untouched", async () => {
    await seed("name: global\nruntime: 4\n");
    const before = await readFileText();
    const exit = await runExit(
      globalConfigSet({ subcommand: "set", key: "runtime", value: "nope" }, filePath()),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(await readFileText()).toBe(before);
  });

  test("serializer rejections fail with LandofileWriteValidationError, existing file untouched", async () => {
    await seed("name: global\nruntime: 4\nservices:\n  web:\n    type: php\n");
    const before = await readFileText();
    const exit = await runExit(
      globalConfigSet(
        {
          subcommand: "set",
          key: "services.web.environment",
          value: '{"bad key":"x"}',
          type: "json",
        },
        filePath(),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) expect(exit.cause.toString()).toContain("LandofileWriteValidationError");
    expect(await readFileText()).toBe(before);
  });
});

describe("meta global config unset", () => {
  test("removes a key", async () => {
    await run(
      globalConfigSet(
        {
          subcommand: "set",
          key: "services.web.type",
          value: "phpval",
        },
        filePath(),
      ),
    );
    const result = await run(
      globalConfigUnset({ subcommand: "unset", key: "services.web.type" }, filePath()),
    );
    expect(result.changed).toBe(true);
    expect(await readFileText()).not.toContain("phpval");
  });

  test("--path is honored when no positional key is given", async () => {
    await run(globalConfigSet({ subcommand: "set", key: "services.web.type", value: "phpval2" }, filePath()));
    const result = await run(
      globalConfigUnset({ subcommand: "unset", path: "services.web.type" }, filePath()),
    );
    expect(result.changed).toBe(true);
    expect(await readFileText()).not.toContain("phpval2");
  });
});

describe("meta global config validate", () => {
  test("valid file returns valid:true", async () => {
    await seed("name: global\nruntime: 4\n");
    const result = await run(globalConfigValidate(filePath()));
    expect(result.valid).toBe(true);
  });

  test("invalid file fails", async () => {
    await seed("name: global\nruntime: 4\nbogus: nope\n");
    const exit = await runExit(globalConfigValidate(filePath()));
    expect(Exit.isFailure(exit)).toBe(true);
  });
});

describe("meta global config writes racing an external save", () => {
  test.each(["set", "unset"] as const)(
    "global config %s re-applies its change over an external save made during validation",
    async (verb) => {
      const before = "name: global\nruntime: 4\nrouter:\n  httpPort: 8081\n";
      const external = `${before}x-external: preserved\n`;
      await seed(before);
      const write =
        verb === "set"
          ? globalConfigSet({ key: "router.httpPort", value: "8080" }, filePath())
          : globalConfigUnset({ key: "router.httpPort" }, filePath());
      const result = await run(
        Effect.gen(function* () {
          const registry = yield* PluginRegistry;
          let saved = false;
          return yield* write.pipe(
            Effect.provideService(PluginRegistry, {
              ...registry,
              list: registry.list.pipe(
                Effect.tap(() =>
                  Effect.promise(async () => {
                    if (saved) return;
                    saved = true;
                    await seed(external);
                  }),
                ),
              ),
            }),
          );
        }),
      );
      expect(result.changed).toBe(true);
      expect(await readFileText()).toBe(
        verb === "set"
          ? external.replace("httpPort: 8081", "httpPort: 8080")
          : "name: global\nruntime: 4\nrouter: {}\nx-external: preserved\n",
      );
    },
  );
});

describe("meta global config dry runs", () => {
  test("a dry-run set doesn't wait for another global change", async () => {
    await seed("name: global\nruntime: 4\n");
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const owner = run(
      withGlobalMutation(
        Effect.promise(async () => {
          held.resolve();
          await release.promise;
        }),
      ),
    );
    try {
      await Promise.race([held.promise, owner]);
      const preview = await run(
        globalConfigSet({ key: "router.httpPort", value: "8080", dryRun: true }, filePath()),
      );
      expect(preview).toMatchObject({ changed: true, dryRun: true });
    } finally {
      release.resolve();
      await owner;
    }
    expect(await readFileText()).toBe("name: global\nruntime: 4\n");
  });
});

describe("meta global config edit via injected editor seam", () => {
  const runner =
    (transform: (content: string) => string): EditorRunner =>
    async ({ content }) => ({ kind: "edited", content: transform(content) });

  test("saves an edited valid Landofile", async () => {
    await seed("name: global\nruntime: 4\n");
    const result = await run(
      globalConfigEdit(
        {
          subcommand: "edit",
          editorRunner: runner((c) => `${c}services:\n  web:\n    type: php\n`),
        },
        filePath(),
      ),
    );
    expect(result.changed).toBe(true);
    expect(await readFileText()).toContain("php");
  });

  const recoveryDir = () => join(dir, "state", "config-recovery");
  const recoveredBuffers = async () => {
    const names = await readdir(recoveryDir()).catch(() => []);
    return Promise.all(
      names.map(async (name) => ({
        name,
        mode: (await lstat(join(recoveryDir(), name))).mode & 0o777,
        content: await readFile(join(recoveryDir(), name), "utf8"),
      })),
    );
  };
  const editDuringUpdate = (current: string, buffer: (content: string) => string, dryRun = false) =>
    globalConfigEdit(
      {
        dryRun,
        editorRunner: async ({ content }) => {
          await seed(current);
          return { kind: "edited", content: buffer(content) };
        },
      },
      filePath(),
    );

  test("merges a buffer with a separate update made while the editor is open", async () => {
    await seed("# global overrides\nname: global\nruntime: 4\n");
    const current = "# global overrides\nname: global\nruntime: 4\nrouter:\n  httpPort: 8081\n";
    const result = await run(
      editDuringUpdate(current, (content) => content.replace("# global overrides", "# edited")),
    );
    expect(result).toMatchObject({ subcommand: "edit", changed: true, merged: true, dryRun: false });
    expect(await readFileText()).toBe(current.replace("# global overrides", "# edited"));
    expect(await recoveredBuffers()).toEqual([]);
  });

  test("keeps an overlapping buffer in a recovery file and leaves the concurrent update", async () => {
    await seed("name: global\nruntime: 4\n");
    const current = "name: global\nruntime: 4\nrouter:\n  httpPort: 8081\n";
    const buffer = "name: global\nruntime: 4\nrouter:\n  httpPort: 8080\n";
    const result = await run(editDuringUpdate(current, () => buffer).pipe(Effect.result));
    const kept = await recoveredBuffers();
    expect(kept).toEqual([{ name: expect.stringMatching(/-lando\.yml$/u), mode: 0o600, content: buffer }]);
    const recoveryFile = join(recoveryDir(), kept[0]?.name ?? "");
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "ConfigWriteConflictError",
        recoveryFile,
        message:
          "Your edits overlap changes made to the global Landofile while the editor was open, so nothing was saved.",
        remediation: `Your edits are saved at ${recoveryFile}. Run \`lando global:config edit\` again and apply them to the current file.`,
      },
    });
    expect(await readFileText()).toBe(current);
  });

  test("a dry run reports the merge and writes nothing", async () => {
    await seed("# global overrides\nname: global\nruntime: 4\n");
    const current = "# global overrides\nname: global\nruntime: 4\nrouter:\n  httpPort: 8081\n";
    const result = await run(
      editDuringUpdate(current, (content) => content.replace("# global overrides", "# edited"), true),
    );
    expect(result).toMatchObject({ subcommand: "edit", changed: true, merged: true, dryRun: true });
    expect(await readFileText()).toBe(current);
    expect(await recoveredBuffers()).toEqual([]);
  });

  test("invokes the editor runner with the user Landofile's parent directory as cwd", async () => {
    await seed("name: global\nruntime: 4\n");
    let capturedCwd = "";
    await run(
      globalConfigEdit(
        {
          subcommand: "edit",
          editorRunner: async ({ content, cwd }) => {
            capturedCwd = cwd;
            return { kind: "edited", content };
          },
        },
        filePath(),
      ),
    );
    expect(capturedCwd).toBe(dirname(filePath()));
  });
});
