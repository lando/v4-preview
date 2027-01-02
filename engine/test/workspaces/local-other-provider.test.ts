import { expect, setDefaultTimeout, test } from "bun:test";
import { exists } from "node:fs/promises";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, ProviderId, type ResourceOwnership, appIdentityKey } from "@lando/sdk/schema";
import { Effect } from "effect";
import { userAppRef } from "../../src/landofile/app-resolution.ts";
import { destroyApp, destroyWorkspaceAppAtRoot } from "../../src/operations/destroy.ts";
import { captureCommandWarnings } from "../../src/services/command-warnings.ts";
import * as Events from "../../src/services/event-service.ts";
import { type RemovalPreview, openLocalWorkspaceReads } from "../../src/workspaces/local.ts";
import type { LocalFixture } from "./local-adapters-fixture.ts";
import { withWorkspace } from "./removal-fixture.ts";

setDefaultTimeout(60_000);

const again = "lando workspace:remove fix-cart";

const unreadable = new ProviderUnavailableError({
  providerId: "other",
  operation: "resource-ownership",
  message: "The record is damaged.",
  remediation: "Repair it.",
});

/** What the records of the provider that the workspace never used say, which each test can change. */
const records = (state: "unreachable" | "idle") => {
  const held: { says: "nothing" | "this app" | "unreadable" } = { says: "nothing" };
  const other = {
    state,
    records: (root: AbsolutePath) =>
      Effect.suspend(() => {
        if (held.says === "unreadable") return Effect.fail(unreadable);
        const record: ResourceOwnership = {
          appRoot: root,
          ownerKey: appIdentityKey("owner", root),
          providerId: ProviderId.make("other"),
          appIds: [AppId.make("before")],
          members: [{ kind: "volume", nativeName: "before_database", appId: AppId.make("before") }],
        };
        return Effect.succeed(held.says === "this app" ? record : undefined);
      }),
  };
  return { held, other };
};

/** Whether `list` and `status` know the state of the workspace, and which providers they blame if not. */
const seen = (fixture: LocalFixture) =>
  Effect.runPromise(
    fixture.provide(
      Effect.gen(function* () {
        const reads = yield* openLocalWorkspaceReads(fixture.projectRoot);
        const list = yield* captureCommandWarnings(reads.list);
        const status = yield* captureCommandWarnings(reads.status("fix-cart"));
        return {
          fresh: [list.value.workspaces[0]?.fresh, status.value.workspace?.fresh],
          silent: [...list.warnings, ...status.warnings].map(({ context }) => context?.providerId),
        };
      }).pipe(Effect.provide(Events.layerRuntime)),
    ),
  );

const destroyByHand = async (fixture: LocalFixture) => {
  const [plan] = fixture.appliedPlans;
  if (plan === undefined) throw new Error("The workspace app was never applied.");
  const target = { plan, root: plan.root, app: userAppRef(plan) };
  await Effect.runPromise(fixture.provide(destroyApp({ volumes: true, yes: true }, target)));
};

const noAnswer = {
  reason: "not-stopped",
  message: expect.stringContaining("it got no complete answer from provider other."),
  remediation: `lando doctor\n${again}`,
};

test("a provider that does not answer and has nothing of this app never holds a removal up", () => {
  const { held, other } = records("unreachable");
  let removing = false;
  return withWorkspace(
    {
      other,
      beforeBringDown: Effect.sync(() => {
        if (removing) held.says = "unreadable";
      }),
    },
    async ({ fixture, folder, refused, removed, row }) => {
      // Left `partial` right after the destroy, as every removal here was before.
      removing = true;
      const refusal = await refused();
      removing = false;
      expect(refusal.receipt).toMatchObject({ delivery: "unfinished" });
      expect(fixture.appliedPlans).toEqual([]);
      expect(await exists(folder)).toBe(true);
      expect((await row())?.state).toBe("partial");

      held.says = "nothing";
      await removed();
      expect(await row()).toBeUndefined();
      expect(await exists(folder)).toBe(false);
    },
  );
});

test.each([false, true])("a removal goes through in one run, destroyed by hand before: %s", (byHand) => {
  const { other } = records("unreachable");
  return withWorkspace({ other }, async ({ fixture, folder, removed, row }) => {
    if (byHand) await destroyByHand(fixture);
    expect(await seen(fixture)).toEqual({ fresh: [true, true], silent: [] });
    await removed();
    expect(fixture.volumes.size).toBe(0);
    expect(await row()).toBeUndefined();
    expect(await exists(folder)).toBe(false);
  });
});

test.each(["this app", "unreadable"] as const)(
  "a provider that does not answer refuses the removal when its records are: %s",
  (says) => {
    const { held, other } = records("unreachable");
    return withWorkspace({ other }, async ({ fixture, folder, commit, refused, removed, row }) => {
      await commit("one");
      const root = AbsolutePath.make(folder);
      const destroy = () => Effect.runPromise(Effect.flip(fixture.provide(destroyWorkspaceAppAtRoot(root))));
      const nothingGone = async () => {
        expect(fixture.appliedPlans).toHaveLength(1);
        expect(fixture.volumes.size).toBe(1);
        expect(await exists(folder)).toBe(true);
      };
      held.says = says;
      expect(await refused({ confirm: () => Effect.die("asked") })).toMatchObject(noAnswer);
      expect((await row())?.state).toBe("stopped");
      await nothingGone();
      // The teardown itself does not pass over that provider either.
      expect(await destroy()).toMatchObject({ _tag: "ProviderUnavailableError", providerId: "other" });
      await nothingGone();

      held.says = "nothing";
      const late = await refused({
        race: {
          at: "update-ref",
          run: async () => {
            held.says = says;
          },
        },
      });
      expect(late).toMatchObject(noAnswer);
      await nothingGone();

      // Without the applied plan, those records are all that is left to go by.
      held.says = "nothing";
      await destroyByHand(fixture);
      held.says = says;
      expect(await seen(fixture)).toEqual({ fresh: [false, false], silent: ["other", "other"] });
      expect(await refused()).toMatchObject(noAnswer);
      expect(await exists(folder)).toBe(true);

      held.says = "nothing";
      await removed();
      expect(await row()).toBeUndefined();
    });
  },
);

test("a provider that is not running counts for the volumes only when its records name this app", () => {
  const { held, other } = records("idle");
  return withWorkspace({ other }, async ({ fixture, commit, removed, refused }) => {
    await commit("one");
    const asked: RemovalPreview[] = [];
    const confirm = (preview: RemovalPreview) =>
      Effect.sync(() => void asked.push(preview)).pipe(Effect.as([]));
    const refusal = await refused({
      confirm,
      race: {
        at: "update-ref",
        run: async () => {
          held.says = "this app";
        },
      },
    });
    // It can hold volumes that the question did not name.
    expect(refusal).toMatchObject({ reason: "changed" });
    expect(fixture.volumes.size).toBe(1);
    held.says = "nothing";
    await removed({ confirm });
    expect(asked.map(({ volumesUnlisted }) => volumesUnlisted)).toEqual([false, false]);
    expect(asked[1]?.volumes).toHaveLength(1);
  });
});
