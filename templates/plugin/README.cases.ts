import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
import { Effect } from "effect";
import type { GuideCase } from "../../scripts/guides/guide-case.ts";

export const cases: readonly GuideCase[] = [
  {
    id: "preview-standalone-plugin",
    reason:
      "Validate and preview the exact files a scoped plugin author can commit, including the SDK archive.",
    tags: ["plugins", "template"],
    layer: "scenario",
    timeout: 120_000,
    run: (context) =>
      Effect.gen(function* () {
        const root = join(context.testDir, "demo");
        const run = (...args: string[]) => context.runCli([...args, "--format=json"]);
        const described = yield* run("create", "plugin", "--describe");
        expect(described.exitCode, described.stdout).toBe(0);
        expect(JSON.parse(described.stdout).result.questions.map((q: { flag: string }) => q.flag)).toEqual([
          "package",
          "variant",
          "cspace",
          "description",
        ]);
        yield* Effect.promise(() =>
          writeFile(
            join(context.testDir, "answers.json"),
            JSON.stringify({
              package: "@acme/lando-plugin-demo",
              variant: "provider",
              cspace: "file",
              description: "Initial",
            }),
          ),
        );
        const args = [
          "plugin",
          "demo",
          "--answers=answers.json",
          "--answer=cspace=acme",
          "--description=Demo plugin",
        ];
        const validation = yield* run("templates:validate", ...args);
        const preview = yield* run("create", ...args, "--dry-run");
        expect(validation.exitCode, validation.stdout).toBe(0);
        expect(preview.exitCode, preview.stdout).toBe(0);
        const plan = JSON.parse(preview.stdout).result;
        expect(JSON.parse(validation.stdout).result).toEqual(plan);
        expect(plan).toMatchObject({
          status: "planned",
          template: { id: "plugin" },
          source: { kind: "bundled" },
        });
        expect(plan.files.every(({ path }: { path: string }) => !path.startsWith("node_modules/"))).toBe(
          true,
        );
        expect(existsSync(root)).toBe(false);

        const created = yield* run("create", ...args);
        expect(created.exitCode, created.stdout).toBe(0);
        const result = JSON.parse(created.stdout).result;
        expect(result).toMatchObject({ status: "created", consent: "exempt", started: false });
        expect(result.files).toEqual(plan.files);
        expect(result.steps).toEqual(
          plan.steps.map((step: { status: string }) => ({
            ...step,
            status: step.status === "planned" ? "completed" : step.status,
          })),
        );
        // The offline kit is materialized after the listed files and is never listed itself.
        expect(existsSync(join(root, "node_modules", "@types", "bun", "package.json"))).toBe(true);
        expect(result.files.every(({ path }: { path: string }) => !path.startsWith("node_modules/"))).toBe(
          true,
        );
        const pkg = yield* Effect.promise(() => Bun.file(join(root, "package.json")).json());
        expect(pkg).toMatchObject({
          name: "@acme/lando-plugin-demo",
          description: "Demo plugin",
          landoPlugin: { contributes: { providers: ["acme-example"] } },
        });
        const sdk = pkg.devDependencies["@lando/sdk"].replace(/^file:\.\//u, "");
        expect(result.files).toContainEqual(expect.objectContaining({ path: sdk, action: "copy" }));
        for (const { path, digest } of result.files) {
          const bytes = yield* Effect.promise(() => readFile(join(root, path)));
          expect(sha256Hex(bytes), path).toBe(digest);
        }
        const conflict = yield* run("create", ...args);
        expect(conflict.exitCode).toBe(1);
        expect(JSON.parse(conflict.stdout).error._tag).toBe("TemplateTargetError");
        expect(yield* Effect.promise(() => Bun.file(join(root, "package.json")).json())).toEqual(pkg);
      }),
  },
  {
    id: "plugin-source-and-input",
    reason:
      "Reject invalid plugin answers before writing and keep local templates separate from the bundled kit.",
    tags: ["plugins", "template"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const create = (...args: string[]) => context.runCli(["create", ...args, "--yes", "--format=json"]);
        for (const flag of ["--package=not a package", "--variant=unknown"]) {
          const invalid = yield* create("plugin", "invalid", flag);
          expect(invalid.exitCode, invalid.stdout).toBe(1);
          expect(JSON.parse(invalid.stdout).error._tag).toBe("PromptValidationError");
          expect(existsSync(join(context.testDir, "invalid"))).toBe(false);
        }
        const source = join(context.testDir, "local");
        const manifest = "id: plugin\ntitle: Local\ndescription: Local files\nversion: 1.0.0\n";
        yield* Effect.promise(async () => {
          await mkdir(join(source, "files"), { recursive: true });
          await writeFile(join(source, "files", "local.txt"), "local");
          await writeFile(join(source, "template.yml"), manifest);
        });
        const local = yield* create("./local", "plain");
        expect(local.exitCode, local.stdout).toBe(0);
        expect(yield* Effect.promise(() => readdir(join(context.testDir, "plain")))).toEqual(["local.txt"]);
        yield* Effect.promise(() =>
          writeFile(
            join(source, "template.yml"),
            `${manifest.replace("id: plugin", "id: child")}extends: plugin\nsteps:\n  - files: {}\n`,
          ),
        );
        const child = yield* create("./local", "child");
        expect(child.exitCode, child.stdout).toBe(1);
        expect(JSON.parse(child.stdout).error._tag).toBe("TemplateManifestError");
        expect(existsSync(join(context.testDir, "child"))).toBe(false);
      }),
  },
];
