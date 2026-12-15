import { expect } from "bun:test";
import { ok } from "node:assert/strict";
import { mkdtemp, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const reports = (cache: string) =>
  Effect.promise(async () =>
    (await readdir(cache, { recursive: true }))
      .filter((path) => path.endsWith(".html"))
      .map((path) => join(cache, path)),
  );

export const cases: readonly GuideCase[] = [
  {
    id: "web-status",
    reason: "Each non-interactive web command leaves a private report without terminal credentials.",
    tags: ["cli", "lifecycle"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const app = yield* context.fixtures.use("app-lifecycle-demo");
        const cache = yield* Effect.promise(() => mkdtemp(join(context.testDir, "cache-")));
        const env = { LANDO_USER_CACHE_ROOT: cache, LANDO_SECRET_WEB_DB: "report-secret-7139" };
        yield* Effect.promise(() =>
          Bun.write(
            join(app, ".lando.local.yml"),
            `services:
  app:
    routes:
      - status.lndo.site:3000
      - preview.lndo.site:3000/invite/opaque-preview-7139
      - ${env.LANDO_SECRET_WEB_DB}.lndo.site:3000
  db:
    creds:
      user: snapshot_reader
      password: '\${secret:WEB_DB}'
`,
          ),
        );

        const report = Effect.fnUntraced(function* (command: string, exitCode: number) {
          const before = yield* reports(cache);
          const run = yield* context.runCli(command, { env });
          expect(run.exitCode, run.stderr).toBe(exitCode);
          const after = yield* reports(cache);
          expect(after).toHaveLength(before.length + 1);
          const path = after.find((candidate) => !before.includes(candidate));
          ok(path);
          expect(run.stderr).toContain(path);
          expect(run.stdout).not.toContain(path);
          if (process.platform !== "win32") {
            const file = yield* Effect.promise(() => stat(path));
            expect(file.mode & 0o077).toBe(0);
          }
          const html = yield* Effect.promise(() => Bun.file(path).text());
          expect(html).toMatch(/<main\b/i);
          expect(html).not.toMatch(/<script\b|<meta\b[^>]*http-equiv\s*=\s*["']?refresh\b/i);
          expect(html).not.toContain("snapshot_reader");
          expect(html).not.toContain(env.LANDO_SECRET_WEB_DB);
          expect(html).not.toContain("preview.lndo.site");
          expect(html).not.toContain("opaque-preview-7139");
          return { html, stdout: run.stdout };
        });

        const started = yield* report("lando start --web", 0);
        expect(started.stdout).toContain("app-lifecycle-demo");
        const plain = yield* context.runCli("lando info", { env });
        expect(plain.exitCode, plain.stderr).toBe(0);
        expect(plain.stdout).toContain("snapshot_reader");
        expect(plain.stdout).toContain("preview.lndo.site");
        expect(yield* reports(cache)).toHaveLength(1);
        const snapshot = yield* report("lando info --web", 0);
        expect(snapshot.stdout).toBe(plain.stdout);
        for (const { html } of [started, snapshot]) {
          expect(html).toMatch(/<a\b[^>]*\bhref=["']https?:\/\/status\.lndo\.site[:/"']/i);
          expect(html).toMatch(/\bdb\b/);
        }
        const start = yield* context.runCli("lando start", { env });
        expect(start.exitCode, start.stderr).toBe(0);
        expect(yield* reports(cache)).toHaveLength(2);
        const failed = yield* report("lando start --web -s missing", 1);
        expect(failed.html).not.toContain("status.lndo.site");
        const stop = yield* context.runCli("lando stop", { env });
        expect(stop.exitCode, stop.stderr).toBe(0);
        const stopped = yield* report("lando info --web", 0);
        expect(stopped.html).not.toContain("status.lndo.site");
        expect(stopped.html).toContain("lando start --web");
      }),
  },
  {
    id: "web-machine-output",
    reason: "Reject machine formats before starting any service or writing a web report.",
    tags: ["cli", "lifecycle"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* context.fixtures.use("app-lifecycle-demo");
        const cache = yield* Effect.promise(() => mkdtemp(join(context.testDir, "cache-")));
        const env = { LANDO_USER_CACHE_ROOT: cache };
        const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
        const start = yield* context.runCli("lando start --web --format=json", { env });
        const snapshot = yield* context.runCli("lando info --web --format=json", { env });
        for (const format of ["yaml", "ndjson"]) {
          const refused = yield* context.runCli(`lando start --web --format=${format}`, { env });
          expect(refused.exitCode, refused.stderr).toBe(2);
        }
        const info = yield* context.runCli("lando info --format=json", { env });
        expect(info.exitCode, info.stderr).toBe(0);
        expect(decode(info.stdout)).toMatchObject({
          result: { services: [{ status: "stopped" }, { status: "stopped" }] },
        });
        expect(yield* reports(cache)).toEqual([]);
        const conflict = {
          ok: false,
          error: { _tag: "CommandInputValidationError", field: "web", reason: "conflict" },
        };
        expect(start.exitCode, start.stderr).toBe(2);
        expect(decode(start.stdout.trimEnd().split("\n").at(-1) ?? "")).toMatchObject({
          _tag: "result",
          envelope: conflict,
        });
        expect(snapshot.exitCode, snapshot.stderr).toBe(2);
        expect(decode(snapshot.stdout)).toMatchObject(conflict);
      }),
  },
];
