import { expect, test } from "bun:test";
import { Effect } from "effect";
import { globalRebuild } from "../../src/operations/global-rebuild.ts";
import { globalRestart } from "../../src/operations/global-restart.ts";
import { globalStart } from "../../src/operations/global-start.ts";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import { makeHarness, plan, web } from "./start-progress-topology-support.ts";

const target = () => ({
  plan,
  root: plan.root,
  app: { kind: "user" as const, id: plan.id, root: plan.root },
});

const artifact = { ref: "node:22", digest: "sha256:web", outcome: "built" as const };
const userArtifacts = () => new Map([[String(web.name), artifact]]);

test.each(["whole", "selected"] as const)(
  "user start (%s) reports the service artifact outcome",
  async (scope) => {
    const harness = makeHarness({ buildArtifacts: userArtifacts });
    const result = await Effect.runPromise(
      startApp(scope === "selected" ? { services: [web.name] } : {}, target()).pipe(
        Effect.provide(harness.layer),
      ),
    );
    expect(result.servicesStarted).toMatchObject([{ name: String(web.name), artifact }]);
  },
);

test.each(["whole", "selected"] as const)(
  "user restart (%s) reports the service artifact outcome",
  async (scope) => {
    const harness = makeHarness({ buildArtifacts: userArtifacts });
    const result = await Effect.runPromise(
      restartApp(scope === "selected" ? { services: [web.name] } : {}, target()).pipe(
        Effect.provide(harness.layer),
      ),
    );
    expect(result.servicesStarted).toMatchObject([{ name: String(web.name), artifact }]);
  },
);

test.each(["whole", "selected"] as const)(
  "user rebuild (%s) reports the service artifact outcome",
  async (scope) => {
    const harness = makeHarness({ buildArtifacts: userArtifacts });
    const result = await Effect.runPromise(
      rebuildApp(scope === "selected" ? { services: [web.name] } : {}, target()).pipe(
        Effect.provide(harness.layer),
      ),
    );
    expect(result.servicesStarted).toMatchObject([{ name: String(web.name), artifact }]);
  },
);

test("explicit global start, restart, and rebuild report each service artifact outcome", async () => {
  const harness = makeHarness({
    globalServiceIds: ["mail"],
    buildArtifacts: (group) =>
      new Map(
        Object.values(group.services).map((service) => [
          String(service.name),
          { ref: `built:${String(service.name)}`, outcome: "built" as const },
        ]),
      ),
  });
  const [started, restarted, rebuilt] = await Effect.runPromise(
    Effect.gen(function* () {
      return [yield* globalStart(), yield* globalRestart(), yield* globalRebuild()] as const;
    }).pipe(Effect.provide(harness.layer)),
  );

  const expected = [{ name: "mail", artifact: { ref: "built:mail", outcome: "built" } }];
  expect(started.servicesStarted).toMatchObject(expected);
  expect(restarted.servicesStarted).toMatchObject(expected);
  expect(rebuilt.servicesRebuilt).toMatchObject(expected);
});
