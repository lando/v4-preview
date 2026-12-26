import { expect } from "bun:test";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../scripts/guides/guide-case.ts";

export const cases: readonly GuideCase[] = [
  {
    id: "preview-apply-and-occupied",
    reason: "Check the Rails file plan and keep an existing Gemfile when create refuses and init succeeds",
    tags: ["template", "rails"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const run = (...args: string[]) =>
          context.runCli(["lando", ...args, "--format=json"], { env: { LANDO_PROVIDER: "disabled" } });
        for (const database of ["postgres", "sqlite"]) {
          const destination = join(context.testDir, database);
          const args = [
            "create",
            "rails",
            destination,
            "--yes",
            ...(database === "sqlite" ? ["--answer=database=sqlite"] : []),
          ];
          const preview = yield* run(...args, "--dry-run");
          expect(preview.exitCode, preview.stderr + preview.stdout).toBe(0);
          const planned = JSON.parse(preview.stdout).result;
          expect(planned).toMatchObject({
            status: "planned",
            source: { kind: "bundled" },
            template: { id: "rails" },
          });
          yield* Effect.promise(async () => {
            await expect(lstat(destination)).rejects.toMatchObject({ code: "ENOENT" });
          });
          const applied = yield* run(...args);
          expect(applied.exitCode, applied.stderr + applied.stdout).toBe(0);
          const result = JSON.parse(applied.stdout).result;
          expect(result).toMatchObject({
            status: "created",
            source: { kind: "bundled" },
            consent: "exempt",
            started: false,
          });
          // Only the preview lists the lines of the new Landofile.
          expect(result.files).toEqual(
            planned.files.map(({ added: _, ...file }: Record<string, unknown>) => file),
          );
          expect(result.files.map(({ path }: { path: string }) => path).sort()).toEqual([
            ".lando.yml",
            "Gemfile",
          ]);
          yield* Effect.promise(async () => {
            expect((await readdir(destination)).sort()).toEqual([".lando.yml", "Gemfile"]);
            for (const { path, digest } of result.files) {
              const bytes = await readFile(join(destination, path));
              expect(new Bun.CryptoHasher("sha256").update(bytes).digest("hex")).toBe(digest);
            }
            expect(Bun.YAML.parse(await readFile(join(destination, ".lando.yml"), "utf8"))).toMatchObject({
              recipe: { id: "rails", options: { database } },
            });
          });
        }
        const occupied = join(context.testDir, "occupied");
        const gemfile = 'source "https://rubygems.org"\ngem "rails", "~> 8.0"\n';
        yield* Effect.promise(async () => {
          await mkdir(occupied);
          await writeFile(join(occupied, "Gemfile"), gemfile);
        });
        const refused = yield* run("create", "rails", occupied, "--yes");
        expect(refused.exitCode).toBe(1);
        expect(JSON.parse(refused.stdout).error._tag).toBe("TemplateTargetError");
        yield* Effect.promise(async () => {
          expect(await readdir(occupied)).toEqual(["Gemfile"]);
          expect(await readFile(join(occupied, "Gemfile"), "utf8")).toBe(gemfile);
        });

        const adopted = yield* context.runCli(["lando", "init", ".", "--recipe", "rails", "--yes"], {
          cwd: occupied,
          env: { LANDO_PROVIDER: "disabled" },
        });
        expect(adopted.exitCode, adopted.stdout + adopted.stderr).toBe(0);
        yield* Effect.promise(async () => {
          expect((await readdir(occupied)).sort()).toEqual([".lando.yml", "Gemfile"]);
          expect(await readFile(join(occupied, "Gemfile"), "utf8")).toBe(gemfile);
          expect(Bun.YAML.parse(await readFile(join(occupied, ".lando.yml"), "utf8"))).toMatchObject({
            name: "occupied",
            recipe: { id: "rails", options: { database: "postgres" } },
          });
        });
      }),
  },
];
