import { expect, setDefaultTimeout, test } from "bun:test";
import { exists } from "node:fs/promises";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { userAppRef } from "../../src/landofile/app-resolution.ts";
import { destroyApp } from "../../src/operations/destroy.ts";
import { startApp } from "../../src/operations/start.ts";
import { withWorkspace } from "./removal-fixture.ts";

setDefaultTimeout(60_000);

test("an app started again after its teardown is stopped first, and then named until it is destroyed", () => {
  let whileBringingDown: Effect.Effect<void, ProviderUnavailableError> = Effect.void;
  return withWorkspace(
    { beforeBringDown: Effect.suspend(() => whileBringingDown) },
    async ({ fixture, folder, commit, removed, refused, row }) => {
      const [plan] = fixture.appliedPlans;
      if (plan === undefined) throw new Error("The workspace app was never applied.");
      whileBringingDown = Effect.promise(() => commit("late")).pipe(Effect.asVoid);
      const interrupted = await refused();
      expect(interrupted).toMatchObject({ reason: "changed", receipt: { completed: ["destroy"] } });
      const requestId = interrupted.receipt?.requestId ?? "";
      const target = { plan, root: plan.root, app: userAppRef(plan) };
      await Effect.runPromise(fixture.provide(startApp({}, target)));

      whileBringingDown = Effect.fail(
        new ProviderUnavailableError({
          providerId: "test",
          operation: "stop",
          message: "Off.",
          remediation: "Turn it on.",
        }),
      );
      expect((await refused({ requestId })).receipt).toMatchObject({ delivery: "unfinished" });
      expect(await exists(folder)).toBe(true);

      whileBringingDown = Effect.void;
      const recreated = await refused({ requestId });
      expect(recreated).toMatchObject({
        reason: "recreated",
        remediation: `cd ${folder}\nlando destroy\ncd ${fixture.projectRoot}\nlando workspace:remove --request ${requestId}`,
      });
      expect(recreated.message).toContain("destroys the app of the folder you are in");
      expect((await row())?.state).toBe("partial");
      await Effect.runPromise(fixture.provide(destroyApp({ volumes: true, yes: true }, target)));
      await removed({ requestId });
      expect(await exists(folder)).toBe(false);
      expect(await row()).toBeUndefined();
    },
  );
});
