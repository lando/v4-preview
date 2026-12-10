import { expect, test } from "bun:test";
import { AppPlan, ProviderId, ServiceName, ServicePlan } from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Schema } from "effect";

test("defaults model a synthetic app with a primary web service and empty events", () => {
  const plan = makeAppPlanFixture();
  expect(Schema.is(AppPlan)(plan)).toBe(true);
  expect(plan.primaryService).toBe(ServiceName.make("web"));
  expect(plan.events).toEqual({});
  expect(plan.valueModel).toBeUndefined();
  const web = plan.services[ServiceName.make("web")];
  expect(web?.artifact).toBeUndefined();
  expect(web?.command).toBeUndefined();
  expect(web?.mounts).toEqual([]);
  expect(web?.provider).toBe(plan.provider);
});

test("overrides replace whole fields and defaults follow the provider", () => {
  const provider = ProviderId.make("custom");
  expect(makeAppPlanFixture({ provider }).services[ServiceName.make("web")]?.provider).toBe(provider);
  const worker = makeServicePlanFixture({ name: ServiceName.make("worker"), provider });
  expect(Schema.is(ServicePlan)(worker)).toBe(true);
  const services = { [worker.name]: worker };
  expect(makeAppPlanFixture({ services, provider }).primaryService).toBeUndefined();
  const elected = makeAppPlanFixture({ services, provider, primaryService: worker.name });
  expect(elected.services).toEqual(services);
  expect(elected.primaryService).toBe(worker.name);
  const empty = makeAppPlanFixture({ services: {} });
  expect(empty.services).toEqual({});
  expect(empty.primaryService).toBeUndefined();
});

test("default collections and metadata are fresh", () => {
  const first = makeAppPlanFixture();
  const second = makeAppPlanFixture();
  expect(first.events).not.toBe(second.events);
  expect(first.routes).not.toBe(second.routes);
  expect(first.metadata).not.toBe(second.metadata);
  expect(first.services[ServiceName.make("web")]?.environment).not.toBe(
    second.services[ServiceName.make("web")]?.environment,
  );
});

test("synthetic defaults survive the public plan codec round trip", () => {
  const plan = makeAppPlanFixture();
  const encoded = Schema.encodeSync(AppPlan)(plan);
  expect(Schema.decodeUnknownSync(AppPlan)(encoded)).toEqual(plan);
});

test("invalid app overrides fail schema validation", () => {
  expect(() => makeAppPlanFixture({ name: 42 as unknown as AppPlan["name"] })).toThrow(
    /Invalid app plan fixture: .*\bname\b/s,
  );
});
