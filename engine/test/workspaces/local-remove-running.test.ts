import { expect, setDefaultTimeout, test } from "bun:test";
import { exists, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { type FileSyncSessionInfo, FileSyncSessionRef } from "@lando/sdk/schema";
import type { LandoEvent } from "@lando/sdk/services";
import { DateTime, Effect } from "effect";
import { userAppRef } from "../../src/landofile/app-resolution.ts";
import { destroyApp } from "../../src/operations/destroy.ts";
import type { RemovalPreview } from "../../src/workspaces/local.ts";
import { withWorkspace } from "./removal-fixture.ts";
import { beginUnfinishedStart } from "./unfinished-start.ts";

setDefaultTimeout(60_000);

const again = "lando workspace:remove fix-cart";

test("a running workspace is asked about once, stopped without its own steps, and removed", () => {
  const events: LandoEvent[] = [];
  return withWorkspace(
    { running: true, onEvent: (event) => void events.push(event) },
    async ({ fixture, folder, commit, removed }) => {
      await commit(
        'name: shop\nprovider: test\nservices:\n  web:\n    type: nginx\nevents:\n  pre-stop:\n    - service: ":host"\n      cmd: exit 7\n',
        ".lando.yml",
      );
      events.length = 0;
      const asked: RemovalPreview[] = [];
      const { result } = await removed({
        confirm: (preview) => Effect.sync(() => asked.push(preview)).pipe(Effect.as([])),
      });
      expect(asked).toHaveLength(1);
      expect(asked[0]?.running).toBe(true);
      expect(result.removed).toContain(folder);
      expect(fixture.appliedPlans).toEqual([]);
      const trees = events.flatMap((event) => (event._tag === "task.tree.start" ? [event.label] : []));
      expect(trees).toEqual([
        "Stop fix-cart",
        "Save the commits of fix-cart",
        expect.stringContaining("Destroy"),
        "Delete the folder of fix-cart",
      ]);
    },
  );
});

test("a refusal of the preview, and a no, stop nothing", () =>
  withWorkspace({ running: true }, async ({ folder, refused, row }) => {
    const before = await row();
    await writeFile(join(folder, "cart.php"), "mine");
    expect(await refused()).toMatchObject({ reason: "untracked" });
    await rm(join(folder, "cart.php"));
    expect(
      await refused({ confirm: () => Effect.die(new Error("no")) }).catch((error) => error),
    ).toMatchObject({
      message: "no",
    });
    expect(await row()).toEqual(before);
    expect(before).toMatchObject({ state: "running", held: true });
  }));

test("files that keep changing are read once more, and then the person is told to stop the app", () =>
  withWorkspace({ running: true }, async ({ fixture, folder, refused, removed, row }) => {
    let commits = 0;
    const move = async () => {
      commits += 1;
      fixture.git(folder, "commit", "-q", "--allow-empty", "-m", `while reading ${commits}`);
    };
    expect(await refused({ race: { at: "status", run: move, times: 2 } })).toMatchObject({
      reason: "not-stopped",
      remediation: `lando workspace:stop fix-cart\n${again}`,
    });
    expect((await row())?.state).toBe("running");
    const { result } = await removed({ race: { at: "status", run: move } });
    expect(result.ref).toBeDefined();
  }));

test("a failed stop removes nothing and names what to look at", () => {
  let failing = false;
  return withWorkspace(
    {
      running: true,
      beforeBringDown: Effect.suspend(() =>
        failing
          ? Effect.fail(
              new ProviderUnavailableError({
                providerId: "test",
                operation: "stop",
                message: "The runtime went away.",
                remediation: "Start it again.",
              }),
            )
          : Effect.void,
      ),
    },
    async ({ folder, refused, removed }) => {
      failing = true;
      const refusal = await refused();
      expect(refusal).toMatchObject({
        _tag: "WorkspaceRemoveRefusedError",
        reason: "not-stopped",
        remediation: "lando workspace:status fix-cart",
      });
      expect(refusal.message).toContain("nothing was removed. The runtime went away. Start it again.");
      expect(await exists(folder)).toBe(true);
      failing = false;
      await removed();
    },
  );
});

test("what the stop leaves behind is refused, and the person learns that the app is stopped", () => {
  let whileStopping = async () => {};
  return withWorkspace(
    { running: true, beforeBringDown: Effect.suspend(() => Effect.promise(whileStopping)) },
    async ({ folder, refused, row }) => {
      whileStopping = () => writeFile(join(folder, "dump.sql"), "");
      const refusal = await refused();
      expect(refusal).toMatchObject({ reason: "untracked", items: ["dump.sql"] });
      expect(refusal.message).toEndWith(
        "Nothing was removed. Its app is stopped now. Start it again: lando workspace:start fix-cart.",
      );
      expect((await row())?.state).toBe("stopped");
    },
  );
});

test("an interrupted start with its folder present is finished by hand first", () =>
  withWorkspace(
    { running: true, preparedSync: { copies: "copies", sessions: [] } },
    async ({ fixture, folder, refused, removed, row }) => {
      const plan = await Effect.runPromise(beginUnfinishedStart(fixture, folder));
      const refusal = await refused();
      expect(refusal).toMatchObject({
        reason: "not-stopped",
        remediation: `cd ${folder}\nlando destroy --keep-data\ncd ${fixture.projectRoot}\n${again}`,
      });
      expect(refusal.message).toContain("lando workspace:start fix-cart");
      expect(refusal.message).toContain("destroys the app of the folder you are in");
      expect((await row())?.state).toBe("running");
      await Effect.runPromise(
        fixture.provide(
          destroyApp({ volumes: false, yes: true }, { plan, root: plan.root, app: userAppRef(plan) }),
        ),
      );
      await removed();
      expect(await exists(folder)).toBe(false);
    },
  ));

test("an interrupted start whose folder is gone keeps only the copies, and says so", () => {
  const events: LandoEvent[] = [];
  const sessions: FileSyncSessionInfo[] = [];
  return withWorkspace(
    {
      running: true,
      preparedSync: { copies: "copies", sessions },
      onEvent: (event) => void events.push(event),
    },
    async ({ fixture, folder, removed, row }) => {
      const { fileSync } = await Effect.runPromise(beginUnfinishedStart(fixture, folder));
      sessions.push(
        ...fileSync.map(({ session }) => ({
          ...session,
          ref: FileSyncSessionRef.make("old"),
          spec: session,
          status: "running" as const,
          lastUpdatedAt: DateTime.makeUnsafe("2026-01-01"),
        })),
      );
      fixture.volumes.set("copies", undefined);
      await rm(folder, { recursive: true });
      expect(sessions).toHaveLength(1);
      const { result } = await removed();
      expect(sessions).toEqual([]);
      expect(result.removed).toEqual([expect.stringMatching(/^volume shop-fix-cart/u)]);
      expect([...fixture.volumes.keys()]).toEqual(["copies"]);
      expect(await row()).toBeUndefined();
      expect(events).toContainEqual(expect.objectContaining({ code: "LANDO_FILE_SYNC_COPIES_KEPT" }));
    },
  );
});
