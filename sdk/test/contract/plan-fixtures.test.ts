import { expect, test } from "bun:test";
import {
  AppPlan,
  AppliedAppPlan,
  CurrentExecutableAppPlan,
  ProviderId,
  ServiceName,
  ServicePlan,
} from "@lando/sdk/schema";
import {
  makeAppPlanFixture,
  makeAppliedAppPlanFixture,
  makeExecutableAppPlanFixture,
  makeServicePlanFixture,
} from "@lando/sdk/test";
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

test("an explicit undefined primary leaves the web service unelected", () => {
  const plan = makeAppPlanFixture({ primaryService: undefined });
  expect(plan.services[ServiceName.make("web")]).toBeDefined();
  expect(plan.primaryService).toBeUndefined();
  expect("primaryService" in plan).toBe(false);
});

test("a services key that differs from the service name is rejected", () => {
  const worker = makeServicePlanFixture({ name: ServiceName.make("worker") });
  expect(() => makeAppPlanFixture({ services: { [ServiceName.make("web")]: worker } })).toThrow(
    /services key "web" holds service "worker"/,
  );
});

test("executable fixtures carry the current value model and its stricter checks", () => {
  const plan = makeExecutableAppPlanFixture();
  expect(Schema.is(CurrentExecutableAppPlan)(plan)).toBe(true);
  expect(plan.valueModel).toBe(1);
  expect(plan.primaryService).toBe(ServiceName.make("web"));
  const web = makeServicePlanFixture({ environment: { "A=B": "1" } });
  expect(() => makeExecutableAppPlanFixture({ services: { [web.name]: web } })).toThrow(
    /Invalid executable app plan fixture/,
  );
  expect(makeAppPlanFixture({ services: { [web.name]: web } }).services[web.name]?.environment).toEqual({
    "A=B": "1",
  });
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

test("applied fixtures model provider records without invocation events", () => {
  const engineIdentity = { fingerprint: "storage", endpoint: "local" };
  const plan = makeAppliedAppPlanFixture({ engineIdentity });
  expect(Schema.is(AppliedAppPlan)(plan)).toBe(true);
  expect("events" in plan).toBe(false);
  expect(plan.engineIdentity).toEqual(engineIdentity);
  expect(plan.primaryService).toBe(ServiceName.make("web"));
  expect(makeAppliedAppPlanFixture({ primaryService: undefined }).primaryService).toBeUndefined();
});

test("applied fixtures reject invalid engine identities and mismatched service names", () => {
  expect(() => makeAppliedAppPlanFixture({ engineIdentity: { fingerprint: "", endpoint: "local" } })).toThrow(
    /Invalid applied app plan fixture: .*fingerprint/s,
  );
  const worker = makeServicePlanFixture({ name: ServiceName.make("worker") });
  expect(() => makeAppliedAppPlanFixture({ services: { [ServiceName.make("web")]: worker } })).toThrow(
    /Invalid applied app plan fixture: services key "web" holds service "worker"/,
  );
});
