import { expect } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const preview = "lando app:config:translate --from lando3 --format=json";

export const cases: readonly GuideCase[] = [
  {
    id: "composer-one-blocks-recipe-write",
    reason: "A PHP recipe without a Composer option must not silently accept Composer 1.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const file = Bun.file(join(context.testDir, ".lando.yml"));
        const source = "name: legacy-wordpress\nrecipe: wordpress\nconfig:\n  composer_version: 1\n";
        yield* Effect.promise(() => Bun.write(file, source));
        const opened = yield* context.runCli(preview);
        expect(opened.exitCode, opened.stdout).toBe(0);
        expect(JSON.parse(opened.stdout).result).toMatchObject({
          targets: [],
          diagnostics: expect.arrayContaining([
            expect.objectContaining({
              kind: "unsupported",
              keyPath: ["config", "composer_version"],
              span: expect.objectContaining({ start: { line: 4, column: 3 } }),
            }),
          ]),
        });
        const written = yield* context.runCli(`${preview} --write`);
        expect(written.exitCode).toBe(1);
        expect(yield* Effect.promise(() => file.text())).toBe(source);
      }),
  },
  {
    id: "convert-mean-node-versions",
    reason: "The converter uses the shipped MEAN recipe choices and emits the requested Node service.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        for (const node of ["24", "26"]) {
          yield* Effect.promise(() =>
            Bun.write(
              join(context.testDir, ".lando.yml"),
              `name: legacy-mean\nrecipe: mean\nconfig:\n  node: ${node}\n`,
            ),
          );
          const written = yield* context.runCli(`${preview} --write`);
          expect(written.exitCode, written.stdout).toBe(0);
          const config = yield* context.runCli("lando app:config --format=json");
          expect(config.exitCode, config.stdout).toBe(0);
          expect(JSON.parse(config.stdout).result.landofile).toMatchObject({
            recipe: { options: { node } },
            services: { api: { type: `node:${node}` } },
          });
        }
      }),
  },
];
