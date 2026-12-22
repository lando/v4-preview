import { expect } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

export const cases: readonly GuideCase[] = [
  {
    id: "variant-edits-and-raw-secrets",
    reason:
      "An inactive service is still editable, but neither raw view nor a selected scalar exposes credentials.",
    tags: ["landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const file = join(context.testDir, ".lando.yml");
        yield* Effect.promise(() =>
          Bun.write(
            file,
            `name: edits
variants:
  - when: "{{ boolean(default(env.TRY_NGINX, '0')) }}"
    config:
      services:
        edge:
          image: nginx:stable
          environment:
            - API_TOKEN=inactive-example-value
  - config:
      services:
        web:
          image: nginx:stable
          environment:
            API_TOKEN: active-example-value
`,
          ),
        );
        const selected = "variants[0].config.services.edge.image";
        const edit = yield* context.runCli(
          "lando app:config set services.edge.image nginx:mainline --format=json",
          { env: { TRY_NGINX: "0" } },
        );
        expect(edit.exitCode, edit.stdout).toBe(0);
        expect(JSON.parse(edit.stdout)).toMatchObject({
          result: { key: selected, affectedPaths: [selected] },
          warnings: [{ code: "LANDO_CONFIG_VARIANT_TARGET", context: { selector: selected } }],
        });
        for (const TRY_NGINX of ["0", "1"]) {
          const read = yield* context.runCli("lando app:config --format=json", { env: { TRY_NGINX } });
          expect(read.exitCode, read.stdout).toBe(0);
          const { landofile } = JSON.parse(read.stdout).result;
          expect(landofile).not.toHaveProperty("variants");
          expect(landofile.services.edge?.image).toBe(TRY_NGINX === "1" ? "nginx:mainline" : undefined);
        }
        for (const command of [
          "lando app:config --source raw",
          "lando app:config get 'variants[0].config.services.edge.environment[0]'",
          "lando app:config get 'variants[1].config.services.web.environment.API_TOKEN'",
        ]) {
          const read = yield* context.runCli(`${command} --format=json`);
          expect(read.exitCode, read.stdout).toBe(0);
          expect(read.stdout).toContain("[redacted]");
          expect(read.stdout).not.toContain("active-example-value");
        }
      }),
  },
];
