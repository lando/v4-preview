import { expect } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";
import { convert, reviewOf } from "./convert-from-lando-3-php-case-support.ts";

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
        const base =
          "name: layers\nlando: ^4\nservices:\n  web:\n    type: node:22\n    environment: [A=1, WIN=old]\n";
        yield* Effect.promise(async () => {
          await Bun.write(canonical, base);
          await Bun.write(
            join(context.testDir, ".lando.local.yml"),
            "# lando-lint: expect-invalid Lando 3 service overrides\nservices:\n  web:\n    overrides:\n      environment: [B=2, WIN=local]\n",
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
            `name: layers\nlando: ^4\nservices:\n  web:\n    type: node:22\n    environment: ["A=1", "{{ env.PRIVATE_ENTRY }}"]\n`,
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
  {
    id: "compiled-php-extension-review",
    reason: "The compiled CLI reports uncertain extensions without rewriting the unselected lower layer.",
    tags: ["translate", "php"],
    layer: "e2e",
    run: (context) =>
      Effect.gen(function* () {
        const lower = Bun.file(join(context.testDir, ".lando.dist.yml"));
        yield* Effect.promise(() =>
          Bun.write(
            lower,
            `lando: "^4"
services:
  web:
    type: php:8.3
    extensions:
      - '{{ eq(default(env.PHP_EXTRA, "apcu"), "apcu") ? "apcu" : "bz2" }}'
`,
          ),
        );
        const before = yield* Effect.promise(() => lower.bytes());
        const legacy = "name: legacy-php-alias\nservices:\n  web:\n    type: lamp-php:8.6\n";
        yield* Effect.promise(() => Bun.write(join(context.testDir, ".lando.yml"), legacy));
        const { reviews } = yield* convert(
          context,
          "lando app:config:translate --from lando3 --format=json --file .lando.yml --write",
        );
        expect(yield* Effect.promise(() => lower.bytes())).toEqual(before);
        expect(reviews).toHaveLength(1);
        const review = reviewOf(reviews, "web");
        expect(review.phpVersion).toBe("8.6");
        expect(review.missing).toContain("soap");
        expect(review.uncertain).toEqual(["apcu", "bz2"]);
        expect(review.missing).not.toContain("apcu");
        expect(review.missing).not.toContain("bz2");
        // Lando 3's PHP 8.6 image had no imap, so the app did not lose it.
        expect([...review.missing, ...review.unavailable]).not.toContain("imap");
        // An expression picks an extension, two files define the service, and --file selects one of them.
        expect(review).not.toHaveProperty("appendSelector");
        const local = `services:\n  web:\n    extensions: [${review.missing.join(", ")}]\n`;
        yield* Effect.promise(() => Bun.write(join(context.testDir, ".lando.local.yml"), local));
        const lint = yield* context.runCli("lando app:config:lint --format=json");
        expect(lint.exitCode, lint.stdout).toBe(0);
        expect(JSON.parse(lint.stdout).result.valid).toBe(true);
      }),
  },
];
