import { expect, test } from "bun:test";
import { LandofileValidationError } from "@lando/sdk/errors";
import { PortablePath, ServiceConfig, landoServiceHomeStoreName as homeStoreName } from "@lando/sdk/schema";
import type { ServiceImageIdentity } from "@lando/sdk/services";
import { makeServicePlanFixture } from "@lando/sdk/test";
import { Schema } from "effect";
import { applyServiceHome, hasCustomImage, serviceHomeIntent } from "../../src/planner/home.ts";

const identity: ServiceImageIdentity = { defaultUser: "root", homes: { root: "/root", node: "/home/node" } };
const basePlan = makeServicePlanFixture({ type: "node:22" });

test.each([
  [
    {},
    undefined,
    { state: "persisted", target: "/root", user: "root", store: homeStoreName("app", "web", "root") },
  ],
  [
    { home: { path: "/chosen" } },
    "node:staff",
    { state: "persisted", target: "/chosen", user: "node", store: homeStoreName("app", "web", "node") },
  ],
  [
    { image: "custom/image", home: { path: "/chosen" } },
    undefined,
    { state: "persisted", target: "/chosen", store: homeStoreName("app", "web") },
  ],
  [{ home: false }, undefined, { state: "disabled" }],
  [{ image: "custom/image" }, "node", { state: "unknown", reason: "custom-image", user: "node" }],
  [{}, "nobody:staff", { state: "unknown", reason: "undeclared-user", user: "nobody" }],
] as const)("sets home status for %j and planned user %s", (config, plannedUser, expected) => {
  const result = applyServiceHome({
    servicePlan: { ...basePlan, ...(plannedUser === undefined ? {} : { user: plannedUser }) },
    serviceName: "web",
    appSlug: "app",
    appRoot: "/tmp/app",
    intent: serviceHomeIntent({
      service: Schema.decodeUnknownSync(ServiceConfig)(config),
      serviceTypeId: "node:22",
      identity,
    }),
  });
  expect(result).not.toBeInstanceOf(LandofileValidationError);
  if (result instanceof LandofileValidationError) return;
  expect(result.home).toEqual(expected);
  expect(result.mounts).toHaveLength(expected.state === "persisted" ? 1 : 0);
});

test("sets unknown no-identity instead of guessing a home", () => {
  const result = applyServiceHome({
    servicePlan: basePlan,
    serviceName: "web",
    appSlug: "app",
    appRoot: "/tmp/app",
    intent: serviceHomeIntent({
      service: Schema.decodeUnknownSync(ServiceConfig)({}),
      serviceTypeId: "lando",
      identity: undefined,
    }),
  });
  expect(result).toMatchObject({ home: { state: "unknown", reason: "no-identity" }, mounts: [] });
});

test.each([undefined, "10001:10001"])(
  "persists an explicit path without catalog identity for user %s",
  (user) => {
    const result = applyServiceHome({
      servicePlan: { ...basePlan, ...(user === undefined ? {} : { user }) },
      serviceName: "web",
      appSlug: "app",
      appRoot: "/tmp/app",
      intent: serviceHomeIntent({
        service: Schema.decodeUnknownSync(ServiceConfig)({ home: { path: "/chosen" } }),
        serviceTypeId: "lando",
        identity: undefined,
      }),
    });
    expect(result).toMatchObject({
      home: {
        state: "persisted",
        target: "/chosen",
        store: homeStoreName("app", "web", user === undefined ? undefined : "10001"),
        ...(user === undefined ? {} : { user: "10001" }),
      },
    });
  },
);

test.each([
  [
    "storage",
    {
      mounts: [
        { type: "volume", store: "mine", target: PortablePath.make("/home/./node/"), readOnly: false },
      ],
    },
    "volume",
  ],
  [
    "bind",
    {
      mounts: [
        {
          type: "bind",
          source: "/tmp/home",
          target: PortablePath.make("/home//node/"),
          readOnly: false,
          realization: "passthrough",
        },
      ],
    },
    "bind",
  ],
  [
    "volume",
    {
      mounts: [{ type: "volume", store: "mine", target: PortablePath.make("/home/node"), readOnly: false }],
    },
    "volume",
  ],
  [
    "tmpfs mount",
    {
      mounts: [
        {
          type: "tmpfs",
          target: PortablePath.make("/home/node"),
          readOnly: false,
          realization: "passthrough",
        },
      ],
    },
    "tmpfs",
  ],
  [
    "appMount",
    {
      mounts: [
        {
          type: "bind",
          role: "app",
          source: "/tmp/app",
          target: PortablePath.make("/home/other/../node"),
          readOnly: false,
          excludes: [],
          includes: [],
          realization: "passthrough",
        },
      ],
    },
    "bind",
  ],
  [
    "tmpfs option",
    {
      mounts: [
        { type: "tmpfs", target: PortablePath.make("/home/node/"), readOnly: false, options: "size=1m" },
      ],
    },
    "tmpfs",
  ],
] as const)("keeps authored %s at the canonical home target", (_name, overrides, mount) => {
  const servicePlan = makeServicePlanFixture({
    ...basePlan,
    user: "node",
    ...overrides,
  });
  const result = applyServiceHome({
    servicePlan,
    serviceName: "web",
    appSlug: "app",
    appRoot: "/tmp/app",
    intent: { serviceType: "node:22", identity },
  });
  expect(result).toMatchObject({ home: { state: "authored", target: "/home/node", mount } });
  if (!(result instanceof LandofileValidationError)) expect(result.mounts).toEqual(servicePlan.mounts);
});

test("does not treat parent or child mounts as the exact home target", () => {
  const servicePlan = makeServicePlanFixture({
    ...basePlan,
    user: "node",
    mounts: [
      { type: "tmpfs", target: PortablePath.make("/home"), readOnly: false },
      {
        type: "tmpfs",
        target: PortablePath.make("/home/node/cache"),
        readOnly: false,
      },
    ],
  });
  const result = applyServiceHome({
    servicePlan,
    serviceName: "web",
    appSlug: "app",
    appRoot: "/tmp/app",
    intent: { serviceType: "node:22", identity },
  });
  expect(result).toMatchObject({ home: { state: "persisted", target: "/home/node" } });
});

test("distinguishes catalog Hub aliases from custom images", () => {
  const config = Schema.decodeUnknownSync(ServiceConfig)({ image: "index.docker.io/library/node:22" });
  expect(hasCustomImage(config, "node:22")).toBe(false);
  expect(hasCustomImage(config, "ghcr.io/library/node:22")).toBe(true);
});
