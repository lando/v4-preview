import { expect } from "bun:test";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ScenarioContext } from "@lando/core/testing";
import { Effect } from "effect";
import type { GuideCase } from "../../scripts/guides/guide-case.ts";

const run = (context: ScenarioContext, ...args: string[]) =>
  context.runCli(["lando", ...args, "--format=json"], { env: { LANDO_PROVIDER: "disabled" } });

export const cases: readonly GuideCase[] = [
  {
    id: "preview-and-init-parity",
    reason: "Verify the bundled template replaces both recipe starter files with equivalent outputs",
    tags: ["template", "node-postgres"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const name = "my-node-pg";
        const starter = join(context.testDir, "starter");
        const legacy = join(context.testDir, "legacy");
        const args = ["create", "node-postgres", starter, "--name", name, "--yes"];
        const preview = yield* run(context, ...args, "--dry-run");
        expect(preview.exitCode, preview.stdout + preview.stderr).toBe(0);
        const planned = JSON.parse(preview.stdout).result;
        expect(planned).toMatchObject({
          status: "planned",
          source: { kind: "bundled" },
          template: { id: "node-postgres" },
        });
        expect(planned.files).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: "package.json",
              action: "render",
              replaced: true,
              existed: false,
            }),
            expect.objectContaining({ path: "server.js", action: "copy", replaced: true, existed: false }),
          ]),
        );
        yield* Effect.promise(async () => {
          await expect(lstat(starter)).rejects.toMatchObject({ code: "ENOENT" });
        });

        const created = yield* run(context, ...args);
        expect(created.exitCode, created.stdout + created.stderr).toBe(0);
        const applied = JSON.parse(created.stdout).result;
        expect(applied).toMatchObject({ status: "created", consent: "exempt", started: false });
        // The preview also carries the lines of the new Landofile.
        expect(applied.files).toEqual(
          planned.files.map(({ added: _, ...file }: Record<string, unknown>) => file),
        );

        const initialized = yield* run(
          context,
          "init",
          legacy,
          "--recipe",
          "node-postgres",
          "--name",
          name,
          "--yes",
        );
        expect(initialized.exitCode, initialized.stdout + initialized.stderr).toBe(0);
        yield* Effect.promise(async () => {
          const files = [".lando.yml", "package.json", "server.js"];
          expect((await readdir(starter)).sort()).toEqual(files);
          expect(applied.files.map(({ path }: { path: string }) => path).sort()).toEqual(files);
          for (const { path, digest } of applied.files) {
            const bytes = await readFile(join(starter, path));
            expect(bytes, path).toEqual(await readFile(join(legacy, path)));
            expect(new Bun.CryptoHasher("sha256").update(bytes).digest("hex"), path).toBe(digest);
          }
          expect(Bun.YAML.parse(await readFile(join(starter, ".lando.yml"), "utf8"))).toMatchObject({ name });
          expect(JSON.parse(await readFile(join(starter, "package.json"), "utf8"))).toMatchObject({ name });
          expect(await readFile(join(starter, "server.js"))).toEqual(
            await readFile(new URL("./files/server.js", import.meta.url)),
          );
        });
      }),
  },
  {
    id: "keep-an-existing-server",
    reason: "Refuse a non-empty destination and keep authored Node files when adopting the recipe",
    tags: ["template", "node-postgres"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const destination = join(context.testDir, "authored");
        const files = {
          "package.json": '{"name":"authored","private":true}\n',
          "server.js": 'console.log("Authored server");\n',
        };
        yield* Effect.promise(async () => {
          await mkdir(destination);
          for (const [path, content] of Object.entries(files))
            await writeFile(join(destination, path), content);
        });

        const refused = yield* run(context, "create", "node-postgres", destination, "--yes");
        expect(refused.exitCode).toBe(1);
        expect(JSON.parse(refused.stdout).error._tag).toBe("TemplateTargetError");
        yield* Effect.promise(async () => {
          expect((await readdir(destination)).sort()).toEqual(Object.keys(files));
          for (const [path, content] of Object.entries(files))
            expect(await readFile(join(destination, path), "utf8")).toBe(content);
        });

        const adopted = yield* context.runCli(["lando", "init", ".", "--recipe", "node-postgres", "--yes"], {
          cwd: destination,
          env: { LANDO_PROVIDER: "disabled" },
        });
        expect(adopted.exitCode, adopted.stdout + adopted.stderr).toBe(0);
        yield* Effect.promise(async () => {
          expect((await readdir(destination)).sort()).toEqual([".lando.yml", ...Object.keys(files)]);
          expect(Bun.YAML.parse(await readFile(join(destination, ".lando.yml"), "utf8"))).toMatchObject({
            recipe: { id: "node-postgres" },
          });
          for (const [path, content] of Object.entries(files))
            expect(await readFile(join(destination, path), "utf8")).toBe(content);
        });
      }),
  },
];
