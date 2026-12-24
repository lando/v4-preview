import { expect } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

export const cases: readonly GuideCase[] = [
  {
    id: "fork-uses-the-approval-of-its-app",
    reason:
      "A fork of an unapproved app names that app and the command that fixes it, --trust-project approves one fork, and app:trust approves every fork (#4136)",
    tags: ["scratch", "approval"],
    layer: "scenario",
    timeout: 120_000,
    run: (context) =>
      Effect.gen(function* () {
        const app = join(context.testDir, "app");
        const shared = join(context.testDir, "outside", "shared");
        const landofile = join(app, ".lando.yml");
        yield* Effect.promise(async () => {
          await Bun.write(join(shared, "note.txt"), "shared-note\n");
          await Bun.write(
            landofile,
            `name: fork-approval
runtime: 4
router:
  enabled: false
services:
  web:
    type: compose
    image: alpine
    volumes:
      - type: bind
        source: ${JSON.stringify(shared)}
        target: /shared
`,
          );
        });
        // From inside the app, and from elsewhere with `--source`.
        const starts = [
          { args: ["scratch:start", "--fork"], cwd: join(app) },
          { args: ["scratch:start", "--fork", "--source", "app"], cwd: context.testDir },
        ];
        const forked = Effect.fnUntraced(function* ({ args, cwd }: (typeof starts)[number], flags: string[]) {
          const { exitCode, stdout } = yield* context.runCli(
            ["lando", ...args, ...flags, "--detach", "--format=json"],
            { cwd },
          );
          expect(exitCode, stdout).toBe(0);
          const { id } = JSON.parse(stdout).result.handle;
          const destroyed = yield* context.runCli(["lando", "scratch:destroy", id, "--yes"], { cwd });
          expect(destroyed.exitCode, destroyed.stdout).toBe(0);
        });
        const refused = Effect.fnUntraced(function* ({ args, cwd }: (typeof starts)[number]) {
          const json = yield* context.runCli(["lando", ...args, "--detach", "--format=json"], { cwd });
          expect(json.exitCode, json.stdout).toBe(1);
          const { error } = JSON.parse(json.stdout);
          expect(error.message).toContain(app);
          expect(error.remediation).toContain(`\`lando app:trust\` in ${app}`);
          expect(json.stdout).toContain(JSON.stringify(landofile));
          const text = yield* context.runCli(["lando", ...args, "--detach"], { cwd });
          expect(text.exitCode).toBe(1);
          expect(`${text.stdout}${text.stderr}`).toContain(app);
        });
        for (const start of starts) {
          yield* refused(start);
          yield* forked(start, ["--trust-project"]);
          yield* refused(start);
        }
        const missing = yield* context.runCli(
          ["lando", "scratch:start", "--fork", "--source", "missing", "--trust-project", "--format=json"],
          { cwd: context.testDir },
        );
        expect(missing.exitCode).toBe(1);
        expect(JSON.parse(missing.stdout).error).toMatchObject({
          _tag: "ScratchAppError",
          operation: "acquire",
        });

        const trust = yield* context.runCli("lando app:trust --format=json", { cwd: app });
        expect(trust.exitCode, trust.stdout).toBe(0);
        for (const start of starts) yield* forked(start, []);
      }),
  },
];
