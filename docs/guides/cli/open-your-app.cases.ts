import { expect } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

export const cases: readonly GuideCase[] = [
  {
    id: "nested-app",
    reason:
      "Inside an app that has not started, lando open never opens the app around it, and a folder with no Landofile still opens the app it is in.",
    tags: ["open", "landofile"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const outer = yield* context.fixtures.use("open-your-app");
        const nested = join(outer, "nested");
        const folder = join(outer, "src", "theme");
        yield* Effect.promise(async () => {
          await Bun.write(
            join(nested, ".lando.yml"),
            "name: open-nested\nservices:\n  app:\n    type: nginx\n    routes:\n      - open-nested.lndo.site\n",
          );
          await Bun.write(join(folder, "index.html"), "");
        });
        const open = (cwd: string, ...target: readonly string[]) =>
          context.runCli(["open", ...target, "--print", "--format=json"], { cwd });

        expect((yield* context.runCli("lando start", { cwd: outer })).exitCode).toBe(0);
        for (const target of [[], ["admin"]]) {
          const inFolder = yield* open(folder, ...target);
          expect(inFolder.exitCode, inFolder.stdout).toBe(0);
          expect(inFolder.stdout).toContain("https://open-demo.lndo.site");
          const inNested = yield* open(nested, ...target);
          expect(inNested.exitCode, inNested.stdout).toBe(1);
          expect(inNested.stdout).toContain("open-nested");
          expect(inNested.stdout).not.toContain("open-demo");
        }
        expect((yield* context.runCli("lando start", { cwd: nested })).exitCode).toBe(0);
        const started = yield* open(nested);
        expect(started.stdout).toContain("https://open-nested.lndo.site");
      }),
  },
];
