import { expect } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const landofile = `name: preview-secrets
lando: "^4"
services:
  web:
    type: compose
    image: alpine
    environment:
      API_TOKEN: 'abc''hunter2'
      DB_PASSWORD: "{{ services.database.creds.password }}"
`;

export const cases: readonly GuideCase[] = [
  {
    id: "translate-over-v4-assignments",
    reason: "After local conversion, inherited variables still follow edits to the v4 Landofile.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const canonical = Bun.file(join(context.testDir, ".lando.yml"));
        const base = "name: layers\nservices:\n  web:\n    type: node:22\n    environment: [A=1, WIN=old]\n";
        yield* Effect.promise(async () => {
          await Bun.write(canonical, base);
          await Bun.write(
            join(context.testDir, ".lando.local.yml"),
            "services:\n  web:\n    overrides:\n      environment: [B=2, WIN=local]\n",
          );
        });
        const translated = yield* context.runCli(
          "lando app:config:translate --from lando3 --file .lando.local.yml --write --format=json",
        );
        expect(translated.exitCode, translated.stdout).toBe(0);
        expect(yield* Effect.promise(() => canonical.text())).toBe(base);
        yield* Effect.promise(() => Bun.write(canonical, base.replace("A=1", "A=updated")));
        const config = yield* context.runCli("lando app:config get services.web.environment --format=json");
        expect(config.exitCode, config.stdout).toBe(0);
        expect(JSON.parse(config.stdout).result.value).toEqual({ A: "updated", B: "2", WIN: "local" });
      }),
  },
  {
    id: "translate-refuses-v4-assignment-name-expression",
    reason: "Conversion identifies the lower assignment by index without disclosing its contents.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await Bun.write(
            join(context.testDir, ".lando.yml"),
            `name: layers\nservices:\n  web:\n    type: node:22\n    environment: ["A=1", "{{ env.PRIVATE_ENTRY }}"]\n`,
          );
          await Bun.write(
            join(context.testDir, ".lando.local.yml"),
            "# lando-lint: expect-invalid Lando 3 service overrides\nservices:\n  web:\n    overrides:\n      environment: [B=2]\n",
          );
        });
        const preview = yield* context.runCli(
          "lando app:config:translate --from lando3 --file .lando.local.yml --format=json",
        );
        expect(preview.exitCode, preview.stdout).toBe(1);
        expect(JSON.parse(preview.stdout).error).toMatchObject({
          _tag: "ConfigTranslateError",
          cause: {
            file: ".lando.yml",
            issues: [{ path: ["services", "web", "environment", 1], source: { layer: "canonical" } }],
          },
        });
        expect(preview.stdout + preview.stderr).not.toContain("PRIVATE_ENTRY");
      }),
  },
  {
    id: "translate-preview-secrets",
    reason: "A preview hides a whole password but shows an expression that only names one.",
    tags: ["translate"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => Bun.write(join(context.testDir, ".lando.yml"), landofile));
        const text = yield* context.runCli("lando app:config:translate");
        const json = yield* context.runCli("lando app:config:translate --format=json");
        expect([text.exitCode, json.exitCode]).toEqual([0, 0]);
        for (const preview of [text.stdout, JSON.parse(json.stdout).result.content]) {
          expect(preview).toContain('DB_PASSWORD: "{{ services.database.creds.password }}"');
          expect(preview).toContain("[redacted]");
          expect(preview).not.toContain("hunter2");
        }
        const written = yield* context.runCli("lando app:config:translate --write");
        expect(written.exitCode, written.stderr).toBe(0);
        const saved = yield* Effect.promise(() => Bun.file(join(context.testDir, ".lando.yml")).text());
        expect(saved).toContain("abc'hunter2");
      }),
  },
];
