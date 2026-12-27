import { expect } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

export const cases: readonly GuideCase[] = [
  {
    id: "package-manager-collision",
    reason: "Help and dispatch explain the eligible services without choosing the primary service.",
    tags: ["node", "tooling"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            `name: managers
primary: web
services:
  web:
    type: node:22
  storybook:
    type: node:lts
  custom:
    type: node:24
    image: custom:1
`,
          ),
        );
        for (const command of ["lando --format=json npm --version", "lando help npm --format=json"]) {
          const result = yield* context.runCli(command);
          expect(result.exitCode, result.stderr).toBe(2);
          const { error } = JSON.parse(result.stdout);
          expect(error).toMatchObject({
            _tag: "UnknownCommandError",
            commandToken: "npm",
            eligibleServices: ["storybook", "web"],
            suggestions: [],
          });
          expect(error.remediation).toContain("lando exec web -- npm");
          expect(error.remediation).toContain("lando exec storybook -- npm");
        }
        const help = yield* context.runCli("lando help npx");
        expect(help.stderr).toContain("lando exec storybook -- npx");
        expect(help.stderr).toContain("lando exec web -- npx");
        const typo = yield* context.runCli("lando help no-such-command --format=json");
        expect(JSON.parse(typo.stdout).error).not.toHaveProperty("eligibleServices");
      }),
  },
];
