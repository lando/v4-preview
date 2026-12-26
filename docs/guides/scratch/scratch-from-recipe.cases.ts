import { expect } from "bun:test";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { ScenarioContext } from "@lando/core/testing";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const runJson = Effect.fnUntraced(function* (context: ScenarioContext, args: readonly string[], cwd: string) {
  const [command = "", ...rest] = args;
  const { exitCode, stdout } = yield* context.runCli(["lando", command, "--format=json", ...rest], { cwd });
  const last = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
  // A command that streams its output ends with the envelope inside a result frame.
  return { exitCode, stdout, body: last.envelope ?? last };
});

const savedApprovals = (context: ScenarioContext) =>
  Effect.promise(() => Bun.file(join(context.testDir, "host", "config", "host-approvals.json")).exists());

/** Both commands that make a scratch app from a recipe. */
const starts = [
  { command: ["scratch:start"], rest: ["--yes", "--detach"], stays: true },
  { command: ["run"], rest: ["--", "true"], stays: false },
];

export const cases: readonly GuideCase[] = [
  {
    id: "trusting-a-recipe-scratch",
    reason:
      "--trust-project approves the host access of one recipe scratch, saves nothing, and leaves the project in the working directory unapproved (#4199)",
    tags: ["scratch", "approval"],
    layer: "scenario",
    timeout: 120_000,
    run: (context) =>
      Effect.gen(function* () {
        const app = join(context.testDir, "app");
        const shared = join(context.testDir, "outside", "shared");
        const evaluated = join(context.testDir, "evaluated");
        const services = {
          web: {
            type: "compose",
            image: "alpine",
            volumes: [{ type: "bind", source: shared, target: "/shared" }],
          },
        };
        const recipe = { title: "Sharing", description: "Mounts a folder of the host.", version: "1.0.0" };
        const config = { lando: "^4", router: { enabled: false }, services };
        yield* Effect.promise(async () => {
          await Bun.write(join(shared, "note.txt"), "shared-note\n");
          await Bun.write(
            join(app, ".lando.ts"),
            `await Bun.write(${JSON.stringify(evaluated)}, "ran");\nexport default ${JSON.stringify({ name: "caller", ...config })};\n`,
          );
          await Bun.write(
            join(context.testDir, "recipes", "sharing", "recipe.yml"),
            `id: sharing
title: ${recipe.title}
description: ${recipe.description}
version: ${recipe.version}
config:
  lando: "^4"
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
          await Bun.write(
            join(context.testDir, "recipes", "sharing-ts", "recipe.ts"),
            `export default ${JSON.stringify({ id: "sharing-ts", ...recipe, config })};\n`,
          );
        });
        const start = (
          { command, rest }: (typeof starts)[number],
          recipe: string,
          flags: readonly string[] = [],
        ) => runJson(context, [...command, "--from", `../recipes/${recipe}`, ...flags, ...rest], app);

        for (const how of starts) {
          const refused = yield* start(how, "sharing");
          expect(refused.exitCode, refused.stdout).toBe(1);
          expect(refused.body.error).toMatchObject({
            _tag: "ScratchAppError",
            remediation: expect.stringContaining("`--trust-project`"),
            cause: {
              _tag: "HostApprovalRequiredError",
              message: expect.stringContaining("recipe ../recipes/sharing "),
              items: [{ kind: "bind-mount", path: ["services", "web", "volumes", 0] }],
            },
          });
          expect(refused.stdout).not.toContain("app:trust");

          const started = yield* start(how, "sharing", ["--trust-project"]);
          expect(started.exitCode, started.stdout).toBe(0);
          expect((yield* start(how, "sharing")).exitCode).toBe(1);

          // `--trust` runs recipe.ts, and `--trust-project` covers what the rendered app uses.
          for (const [flags, missing] of [
            [["--trust-project"], "RecipeTrustRequiredError"],
            [["--trust"], "HostApprovalRequiredError"],
          ] as const)
            expect((yield* start(how, "sharing-ts", flags)).body.error.cause._tag).toBe(missing);
          const both = yield* start(how, "sharing-ts", ["--trust", "--trust-project"]);
          expect(both.exitCode, both.stdout).toBe(0);

          if (how.stays)
            for (const { body } of [started, both]) {
              const destroy = ["scratch:destroy", "--yes", body.result.handle.id];
              expect((yield* runJson(context, destroy, app)).exitCode).toBe(0);
            }
        }

        expect(yield* savedApprovals(context)).toBe(false);
        const project = yield* runJson(context, ["app:config"], app);
        expect(project.stdout).toContain("HostApprovalRequiredError");
        expect(
          yield* Effect.promise(() =>
            stat(evaluated).then(
              () => true,
              () => false,
            ),
          ),
        ).toBe(false);
      }),
  },
];
