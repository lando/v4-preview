import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLandoRuntime } from "@lando/core";
import { Effect } from "effect";
import { makeScenarioProvider } from "../../src/testing/scenario-provider.ts";

const appName = "app-handle-stop-hooks";

const landofile = (provider: string, step: string, marker: string): string => `name: ${appName}
runtime: 4
provider: ${provider}
services:
  web:
    image: alpine
    home: false
tooling:
  mark:
    service: ":host"
    cmd: echo ${step} >> ${marker}
events:
  pre-stop:
    - task: mark
  post-stop:
    - service: ":host"
      cmd: echo post >> ${marker}
`;

const withAppRoot = async <A>(use: (root: string) => Promise<A>): Promise<A> => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-app-handle-stop-hooks-")));
  try {
    return await use(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

describe("app handle stop hooks", () => {
  test("runs the tooling the current Landofile declares", async () => {
    await withAppRoot(async (root) => {
      const file = join(root, ".lando.yml");
      const provider = makeScenarioProvider();
      await Bun.write(file, landofile("test", "old", join(root, "marker")));

      const { outcome, events } = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* openLandoRuntime({
              cwd: root,
              plugins: { policy: "bundled-only", layers: [provider.layer, provider.hostServices] },
            });
            const app = yield* runtime.app();
            yield* app.start();
            // A tooling edit after start must reach the stop step, not the record's compiled copy.
            yield* Effect.promise(() => Bun.write(file, landofile("test", "new", join(root, "marker"))));
            const stopped = yield* (yield* runtime.app()).stop();
            return { outcome: stopped.outcome, events: stopped.landofileEvents };
          }),
        ),
      );

      expect(outcome).toBe("stopped");
      expect(events).toEqual({ status: "ran" });
      expect(await readFile(join(root, "marker"), "utf8")).toBe("new\npost\n");
    });
  }, 30_000);

  test("reports a Landofile that describes another provider as skipped and runs no steps", async () => {
    await withAppRoot(async (root) => {
      const file = join(root, ".lando.yml");
      const provider = makeScenarioProvider();
      await Bun.write(file, landofile("test", "old", join(root, "marker")));

      const { outcome, events } = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* openLandoRuntime({
              cwd: root,
              plugins: { policy: "bundled-only", layers: [provider.layer, provider.hostServices] },
            });
            const app = yield* runtime.app();
            yield* app.start();
            yield* Effect.promise(() => Bun.write(file, landofile("docker", "old", join(root, "marker"))));
            const stopped = yield* (yield* runtime.app()).stop();
            return { outcome: stopped.outcome, events: stopped.landofileEvents };
          }),
        ),
      );

      expect(outcome).toBe("stopped");
      expect(events?.status).toBe("skipped");
      expect(events?.status === "skipped" ? events.reason : "").toContain("provider");
      expect(await Bun.file(join(root, "marker")).exists()).toBe(false);
    });
  }, 30_000);
});
