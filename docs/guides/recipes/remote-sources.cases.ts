import { expect } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

export const cases: readonly GuideCase[] = [
  {
    id: "describe-bundled-readiness",
    reason: "A bundled recipe names existing Landofiles without suggesting directory validation.",
    tags: ["recipes"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const command = ["recipes:describe", "mean"];
        const json = ["--format=json", "--jq", "[.result.readiness, .result.conflicts]"];
        const ready = yield* context.runCli([...command, ...json]);
        expect(ready.exitCode, ready.stderr).toBe(0);
        expect(JSON.parse(ready.stdout)).toEqual(["ready", []]);

        const readyText = yield* context.runCli([...command, "--renderer=plain"]);
        expect(readyText.exitCode, readyText.stderr).toBe(0);
        expect(readyText.stdout).not.toContain("lando meta recipes validate");

        yield* Effect.promise(() => writeFile(join(context.testDir, ".lando.yml"), "name: incumbent\n"));
        const conflict = yield* context.runCli([...command, ...json]);
        expect(conflict.exitCode, conflict.stderr).toBe(0);
        expect(JSON.parse(conflict.stdout)).toEqual(["conflict", [".lando.yml"]]);

        for (const renderer of ["--renderer=plain", "--color=always"]) {
          const text = yield* context.runCli([...command, renderer]);
          expect(text.exitCode, text.stderr).toBe(0);
          expect(text.stdout).toContain(".lando.yml");
          expect(text.stdout).not.toContain("lando meta recipes validate");
        }

        yield* Effect.promise(() => writeFile(join(context.testDir, ".lando.ts"), "export default {};\n"));
        const both = yield* context.runCli([...command, ...json]);
        expect(both.exitCode, both.stderr).toBe(0);
        const [readiness, conflicts] = JSON.parse(both.stdout);
        expect(readiness).toBe("conflict");
        expect(conflicts.toSorted()).toEqual([".lando.ts", ".lando.yml"]);
      }),
  },
  {
    id: "describe-local-validation-command",
    reason: "The displayed validation command works for a local recipe path with a space.",
    tags: ["recipes"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const path = "./recipe sources/small";
        const source = join(context.testDir, path);
        yield* Effect.promise(async () => {
          await mkdir(source, { recursive: true });
          await writeFile(
            join(source, "recipe.yml"),
            "id: small\ntitle: Small\ndescription: Local recipe\nversion: 1.0.0\nconfig:\n  runtime: 4\n",
          );
        });
        const args = ["recipes:describe", path];
        const description = yield* context.runCli([...args, "--renderer=plain"]);
        expect(description.exitCode, description.stderr).toBe(0);
        const hint = description.stdout.match(/lando meta recipes validate [^\r\n]+/)?.[0];
        expect(hint).toBeDefined();
        if (hint === undefined) return;

        const json = ["--format=json", "--jq", "[.result.id, .result.readiness, .result.conflicts]"];
        const described = yield* context.runCli([...args, ...json]);
        expect(described.exitCode, described.stderr).toBe(0);
        expect(JSON.parse(described.stdout)).toEqual(["small", "ready", []]);

        yield* Effect.promise(() => writeFile(join(context.testDir, ".lando.ts"), "export default {};\n"));
        const checked = yield* context.runCli(`${hint} --format=json --jq '${json[2]}'`);
        expect(checked.exitCode, checked.stdout + checked.stderr).toBe(0);
        expect(JSON.parse(checked.stdout)).toEqual(["small", "conflict", [".lando.ts"]]);

        for (const renderer of ["--renderer=plain", "--color=always"]) {
          const text = yield* context.runCli(`${hint} ${renderer}`);
          expect(text.exitCode, text.stderr).toBe(0);
          expect(text.stdout).toContain(".lando.ts");
        }
      }),
  },
  {
    id: "describe-conflict-before-answers",
    reason: "A recipe that still needs answers names an existing Landofile before anyone supplies them.",
    tags: ["recipes"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const source = join(context.testDir, "asks");
        yield* Effect.promise(async () => {
          await mkdir(source);
          await writeFile(
            join(source, "recipe.yml"),
            "id: asks\ntitle: Asks\ndescription: Asks first\nversion: 1.0.0\noptions:\n  docroot:\n    type:\n      kind: string\n    prompt:\n      message: Docroot\nconfig:\n  runtime: 4\n",
          );
        });
        const query = [
          "--format=json",
          "--jq",
          "[.result.readiness, .result.conflicts, .result.missingAnswers]",
        ];
        const asks = yield* context.runCli(["recipes:describe", "./asks", ...query]);
        expect(asks.exitCode, asks.stdout + asks.stderr).toBe(0);
        expect(JSON.parse(asks.stdout)).toEqual(["requires-input", [], ["docroot"]]);

        yield* Effect.promise(() => writeFile(join(context.testDir, ".lando.yml"), "name: incumbent\n"));
        for (const command of [
          ["recipes:describe", "./asks"],
          ["meta:recipes:validate", "./asks"],
        ]) {
          const blocked = yield* context.runCli([...command, ...query]);
          expect(blocked.exitCode, blocked.stdout + blocked.stderr).toBe(0);
          expect(JSON.parse(blocked.stdout)).toEqual(["conflict", [".lando.yml"], ["docroot"]]);
        }
      }),
  },
];
