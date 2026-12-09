import { expect, onTestFinished, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeAppliedPlanStore } from "@lando/container-runtime/applied-state";
import { AbsolutePath, AppliedAppPlan, PortablePath, ServiceName, planAppIdentity } from "@lando/sdk/schema";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { makeStateStore } from "@lando/state-store/service";
import { Effect, Schema } from "effect";
import { plan, service } from "./fixtures/environment-values.ts";

const fileAccess = { enforce: async () => undefined, verify: async () => undefined };
const worker = ServiceName.make("worker");
const recorded: AppliedAppPlan = {
  ...plan,
  identity: planAppIdentity(plan),
  engineIdentity: { fingerprint: "recorded", endpoint: "unix:///recorded.sock" },
  services: {
    [service.name]: service,
    [worker]: {
      ...service,
      name: worker,
      mounts: [{ type: "volume", store: "data", target: PortablePath.make("/data"), readOnly: false }],
    },
  },
  stores: [{ name: "data", scope: "app", kind: "data" }],
};

for (const layout of ["per-app", "record"] as const) {
  test.each([
    { web: false, worker: true, expected: worker },
    { web: false, worker: false, expected: undefined },
    { web: true, worker: true, expected: undefined },
  ])(`lifts only a sole v16 primary claim (${layout}: web=$web, worker=$worker)`, async (claims) => {
    const root = await mkdtemp(join(tmpdir(), "lando-applied-primary-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const perApp = layout === "per-app";
    const target = join(root, perApp ? `applied-plans/${recorded.id}.json` : "applied-plans.json");
    await mkdir(dirname(target), { recursive: true });
    const encoded = Schema.encodeSync(AppliedAppPlan)(recorded);
    const raw = {
      ...encoded,
      services: {
        web: { ...encoded.services.web, primary: claims.web },
        worker: { ...encoded.services.worker, primary: claims.worker },
      },
    };
    await writeFile(target, JSON.stringify({ version: 16, data: perApp ? raw : { [recorded.id]: raw } }));
    const state = makePluginStateStore(
      makeStateStore({ privateFileAccess: fileAccess }),
      AbsolutePath.make(root),
      fileAccess,
    );
    const store = perApp
      ? makeAppliedPlanStore({ providerId: "docker", layout: "per-app" })
      : makeAppliedPlanStore({ providerId: "podman", layout: "record" });

    const read = await Effect.runPromise(store.inspectAppliedPlan(state, recorded.id));

    expect(read).toMatchObject({ status: "readable" });
    if (read.status !== "readable") throw new Error(`Historical plan is ${read.status}`);
    expect(read.plan).toEqual({
      ...recorded,
      ...(claims.expected === undefined ? {} : { primaryService: claims.expected }),
    });
    for (const item of Object.values(read.plan.services)) expect(item).not.toHaveProperty("primary");
  });
}
