import { expect, test } from "bun:test";
import { ScratchAppError } from "@lando/sdk/errors";
import { AppliedAppPlan, PortablePath, appliedPlanRecord } from "@lando/sdk/schema";
import { makeAppliedAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Schema } from "effect";
import { decodeScratchPlan } from "../../src/scratch-app/service.ts";
import { plan, web } from "../operations/start-progress-topology-support.ts";

/** Scratch cache bytes from before endpoint/filter `kind` used `_tag` / `type`. */
const asPreKindWire = (wire: typeof AppliedAppPlan.Encoded) => ({
  ...wire,
  services: Object.fromEntries(
    Object.entries(wire.services).map(([name, service]) => [
      name,
      { ...service, endpoints: service.endpoints.map(({ kind, ...rest }) => ({ ...rest, _tag: kind })) },
    ]),
  ),
  routes: wire.routes.map((route) =>
    route.filters === undefined
      ? route
      : { ...route, filters: route.filters.map(({ kind, ...rest }) => ({ ...rest, type: kind })) },
  ),
});

test("scratch cache migration preserves the legacy app, storage, and raw volume mounts", () => {
  const wire = asPreKindWire(Schema.encodeSync(AppliedAppPlan)(appliedPlanRecord(plan)));
  const legacy = {
    ...wire,
    services: {
      [web.name]: {
        ...wire.services[web.name],
        appMount: {
          source: "/old",
          target: "/app",
          readOnly: false,
          realization: "accelerated",
          excludes: [],
          includes: [],
        },
        storage: [{ store: "data", target: "/data", readOnly: false }],
        mounts: [
          {
            type: "volume",
            source: "legacy-cache",
            target: "/cache",
            readOnly: true,
            realization: "passthrough",
          },
        ],
      },
    },
  };
  const result = decodeScratchPlan(legacy);
  expect(result.services[web.name]?.mounts).toEqual([
    {
      type: "bind",
      role: "app",
      source: "/old",
      target: PortablePath.make("/app"),
      readOnly: false,
      realization: "accelerated",
      mountKey: "app-mount",
      excludes: [],
      includes: [],
    },
    { type: "volume", store: "legacy-cache", target: PortablePath.make("/cache"), readOnly: true },
    { type: "volume", store: "data", target: PortablePath.make("/data"), readOnly: false },
  ]);
});

test("scratch cache migration fails closed for an ambiguous legacy target", () => {
  const wire = asPreKindWire(Schema.encodeSync(AppliedAppPlan)(appliedPlanRecord(plan)));
  const legacy = {
    ...wire,
    services: {
      [web.name]: {
        ...wire.services[web.name],
        mounts: [],
        storage: [
          { store: "first", target: "/data", readOnly: false },
          { store: "second", target: "/data", readOnly: false },
        ],
      },
    },
  };
  expect(() => decodeScratchPlan(legacy)).toThrow(ScratchAppError);
});

test("scratch cache decoding preserves current mount identities", () => {
  const current = makeAppliedAppPlanFixture({
    ...appliedPlanRecord(plan),
    services: {
      [web.name]: makeServicePlanFixture({
        ...web,
        mounts: [
          {
            type: "bind",
            source: "/host",
            target: PortablePath.make("/app"),
            readOnly: false,
            realization: "accelerated",
            mountKey: "stable-key",
          },
        ],
      }),
    },
    primaryService: plan.primaryService,
  });
  expect(decodeScratchPlan(Schema.encodeSync(AppliedAppPlan)(current))).toEqual(current);
});
