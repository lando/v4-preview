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
