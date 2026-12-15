import { expect } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

export const cases: readonly GuideCase[] = [
  {
    id: "literal-shell-parameter",
    reason: "Verify warnings keep lint valid and apply only to whole bare service environment values.",
    tags: ["lint"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const landofile = join(context.testDir, ".lando.yml");
        const fragment = join(context.testDir, "service-env.yml");
        yield* Effect.promise(() =>
          Bun.write(
            landofile,
            `name: literal-shell-parameter
includes: [service-env.yml]
services:
  web:
    type: nginx
    command: echo $HOME
`,
          ),
        );
        const env = { DB_HOST: "db.example.test", B: "list.example.test" };
        const lintConfig = () => context.runCli("lando app:config:lint --format=json", { env });
        const writeEnvironment = (entries: string) =>
          Effect.promise(() => Bun.write(fragment, `services:\n  web:\n    environment:\n${entries}\n`));
        const mapPath = ["services", "web", "environment", "DB_HOST"];
        const cases = [
          {
            entries: "      DB_HOST: $DB_HOST",
            path: mapPath,
            scalar: '"{{ env.DB_HOST }}"',
            prefix: "      DB_HOST: ",
            resolved: { DB_HOST: "db.example.test", GREETING: "hi $HOME", ESCAPED: "${DB_HOST}" },
            controls: '\n      GREETING: "hi $HOME"\n      ESCAPED: "$${DB_HOST}"',
          },
          {
            entries: "      - A=$B",
            path: ["services", "web", "environment", 0],
            scalar: '"A={{ env.B }}"',
            prefix: "      - ",
            resolved: { A: "list.example.test" },
            controls: "",
          },
        ];
        for (const { entries, path, scalar, prefix, resolved, controls } of cases) {
          yield* writeEnvironment(entries);
          const lint = yield* lintConfig();
          expect(lint.exitCode, lint.stdout).toBe(0);
          const { result } = JSON.parse(lint.stdout);
          expect(result.valid).toBe(true);
          expect(result.file).toBe(fragment);
          expect(result.violations).toEqual([
            expect.objectContaining({
              rule: "env.literal-shell-parameter",
              severity: "warning",
              scopes: ["fragment"],
              source: { file: fragment, layer: "canonical", path },
              path,
              suggestion: `If you meant your host's value, write ${scalar}.`,
            }),
          ]);
          yield* writeEnvironment(`${prefix}${scalar}${controls}`);
          const repaired = yield* lintConfig();
          expect(repaired.exitCode, repaired.stdout).toBe(0);
          expect(JSON.parse(repaired.stdout).result).toMatchObject({ valid: true, violations: [] });
          const config = yield* context.runCli("lando app:config --format=json", { env });
          expect(config.exitCode, config.stdout).toBe(0);
          expect(JSON.parse(config.stdout).result.landofile.services.web.environment).toEqual(resolved);
        }
      }),
  },
  {
    id: "nested-finding-with-broken-script",
    reason: "A nested include error does not move the script path away from its app-relative base.",
    tags: ["lint"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const landofile = join(context.testDir, ".lando.yml");
        const fragment = join(context.testDir, "config", "services.yml");
        const script = join(context.testDir, ".lando", "scripts", "bad.bun.sh");
        yield* Effect.promise(() => Bun.write(fragment, "services:\n  web:\n    init: wrong\n"));
        yield* Effect.promise(() => Bun.write(script, "# No front matter\n"));
        yield* Effect.promise(() =>
          Bun.write(
            landofile,
            "name: lint-paths\nincludes: [config/services.yml]\nservices:\n  web:\n    type: nginx\n    environment:\n      DB_HOST: $DB_HOST\n",
          ),
        );
        const mixed = yield* context.runCli("lando app:config:lint --format=json");
        expect(mixed.exitCode).toBe(1);
        expect(JSON.parse(mixed.stdout).result).toMatchObject({
          valid: false,
          violations: expect.arrayContaining([
            expect.objectContaining({
              rule: "env.literal-shell-parameter",
              severity: "warning",
              source: expect.objectContaining({ file: landofile }),
            }),
            expect.objectContaining({
              severity: "error",
              source: expect.objectContaining({ file: fragment }),
            }),
            expect.objectContaining({
              rule: "script.front-matter",
              severity: "error",
              source: expect.objectContaining({ file: script }),
            }),
          ]),
        });
        const text = yield* context.runCli("lando app:config:lint");
        expect(text.exitCode).toBe(1);
        expect(text.stdout).toContain("  .lando/scripts/bad.bun.sh: error [script.front-matter]");
      }),
  },
];
