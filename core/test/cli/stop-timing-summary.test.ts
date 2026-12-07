import { expect, test } from "bun:test";
import { AppId, ProviderId, ServiceName } from "@lando/sdk/schema";

import { renderDestroyAppResult } from "../../src/cli/commands/destroy.ts";
import { renderStopAppResult } from "../../src/cli/commands/stop.ts";

const web = ServiceName.make("web");
const lando = ProviderId.make("lando");

test("stop joins request timing to the exact inspected container when service names repeat", () => {
  const result = {
    app: "shop",
    servicesStopped: ["web", "web"],
    containers: [
      { service: web, containerId: "web-new", action: "stopped", stopRequest: { elapsedMs: 1234 } },
      {
        service: web,
        containerId: "web-old",
        action: "stopped",
        stopRequest: { elapsedMs: 10_020, gracePeriodSeconds: 10 },
      },
    ],
    shutdownObservations: [
      {
        appId: AppId.make("old-shop"),
        providerId: lando,
        service: web,
        containerId: "web-old",
        status: "exited",
        exitCode: 137,
      },
      {
        appId: AppId.make("shop"),
        providerId: lando,
        service: web,
        containerId: "web-new",
        status: "exited",
        exitCode: 0,
      },
    ],
  } as const;

  expect(renderStopAppResult(result)).toBe(
    "stopped: shop - web (old-shop: exit 137, 10.0 s of 10 s grace; shop: exit 0, 1.2 s)",
  );
});

test.each([
  ["an id prefix", "web"],
  ["no id", undefined],
] as const)("stop does not attach timing to an observation with %s", (_case, containerId) => {
  const result = {
    app: "shop",
    servicesStopped: ["web"],
    containers: [
      { service: web, containerId: "web-replacement", action: "stopped", stopRequest: { elapsedMs: 500 } },
    ],
    shutdownObservations: [
      {
        appId: AppId.make("shop"),
        providerId: lando,
        service: web,
        ...(containerId === undefined ? {} : { containerId }),
        status: "exited",
        exitCode: 143,
      },
    ],
  } as const;

  expect(renderStopAppResult(result)).toBe("stopped: shop - web (exit 143)");
});

test("destroy shows timing beside exit details and leaves unobserved services bare", () => {
  const result = {
    app: "shop",
    servicesDestroyed: ["db", "web"],
    dataVolumesRemoved: false,
    cacheVolumesRemoved: false,
    snapshotsRemoved: 0,
    containers: [
      { service: ServiceName.make("db"), containerId: "db", action: "removed" },
      { service: web, containerId: "web", action: "removed", stopRequest: { elapsedMs: 2000 } },
    ],
    shutdownObservations: [
      {
        appId: AppId.make("shop"),
        providerId: lando,
        service: web,
        containerId: "web",
        status: "exited",
        exitCode: 0,
      },
    ],
  } as const;

  expect(renderDestroyAppResult(result)).toBe(
    "destroyed: shop - db, web (exit 0, 2.0 s) (volumes preserved)",
  );
});
