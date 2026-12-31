import { AbsolutePath, PortablePath, ServiceName } from "@lando/sdk/schema";
import { Effect } from "effect";
import { userAppRef } from "../../src/landofile/app-resolution.ts";
import { beginOrResumeAcceleratedStart } from "../../src/operations/accelerated-start-journal.ts";
import { withAcceleratedBind } from "../accelerated-plan.ts";
import type { LocalFixture } from "./local-adapters-fixture.ts";

/** Leaves, and answers with, what a `create` or `start` killed on Windows leaves: a file sync journal that names no finished start. */
export const beginUnfinishedStart = (fixture: LocalFixture, folder: string) =>
  Effect.suspend(() => {
    const root = AbsolutePath.make(folder);
    const recorded = fixture.appliedPlans.find((plan) => plan.root === root);
    if (recorded === undefined) return Effect.die(new Error("The workspace app was never applied."));
    const plan = withAcceleratedBind({ ...recorded, fileSync: [] }, ServiceName.make("web"), {
      type: "bind",
      source: root,
      target: PortablePath.make("/app"),
      readOnly: false,
      realization: "accelerated",
      mountKey: "app-mount",
      excludes: [],
    });
    return fixture.provide(beginOrResumeAcceleratedStart(plan, userAppRef(plan))).pipe(Effect.as(plan));
  });
