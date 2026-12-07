import { expect, test } from "bun:test";
import { Effect } from "effect";
import { COMMAND_SUPERVISION_EXTENSION_KEY } from "../src/command-supervision.ts";
import { dockerLifecycleDialect, libpodLifecycleDialect } from "../src/dialect.ts";
import {
  containerName,
  createBody,
  ctx,
  fakeApi,
  planFor,
  servicePlan,
  supervisorEntrypoint,
} from "./command-supervision-create-fixture.ts";
import { bringUp } from "./support/service-creation.ts";

test.each([
  ["libpod", libpodLifecycleDialect],
  ["docker", dockerLifecycleDialect],
] as const)(
  "a supervised string command wraps the entrypoint on the %s dialect",
  async (_dialect, dialect) => {
    const service = servicePlan({ command: "node server.mjs" });
    const plan = planFor(service);
    const fake = fakeApi(plan);
    await Effect.runPromise(bringUp(plan, { api: fake.api, ctx, dialect }));
    const body = createBody(fake.requests, containerName(service));
    expect(body.Entrypoint).toEqual(supervisorEntrypoint(15, 10, "docker-entrypoint.sh"));
    expect(body.Cmd).toEqual(["sh", "-c", "node server.mjs"]);
    expect(body.StopSignal).toBe("SIGTERM");
    expect(body.StopTimeout).toBe(10);
  },
);

test("a supervised built artifact wraps the tag it builds", async () => {
  const service = servicePlan({
    command: ["npm", "run", "start"],
    artifact: { kind: "ref", ref: "lando-build-supervision-create-web", origin: "build" },
  });
  const plan = planFor(service);
  const fake = fakeApi(plan);
  await Effect.runPromise(bringUp(plan, { api: fake.api, ctx }));
  const body = createBody(fake.requests, containerName(service));
  expect(body.Cmd).toEqual(["npm", "run", "start"]);
  expect(body.Entrypoint).toEqual(supervisorEntrypoint(15, 10, "docker-entrypoint.sh"));
  expect(
    fake.requests.some((request) => request.path === "/images/lando-build-supervision-create-web/json"),
  ).toBe(true);
});

test("authored stop knobs reach both the engine and the helper", async () => {
  const service = servicePlan({
    command: "node server.mjs",
    extensions: {
      [COMMAND_SUPERVISION_EXTENSION_KEY]: "service-run",
      compose: { stop_signal: "SIGUSR1", stop_grace_period: 2 },
    },
  });
  const plan = planFor(service);
  const fake = fakeApi(plan);
  await Effect.runPromise(bringUp(plan, { api: fake.api, ctx }));
  const body = createBody(fake.requests, containerName(service));
  expect(body.StopSignal).toBe("SIGUSR1");
  expect(body.StopTimeout).toBe(2);
  expect(body.Entrypoint).toEqual(supervisorEntrypoint(10, 2, "docker-entrypoint.sh"));
});

test("an authored entrypoint issues no image request and keeps its place in the helper argv", async () => {
  const service = servicePlan({ command: "node server.mjs", entrypoint: ["tini", "--"] });
  const plan = planFor(service);
  const fake = fakeApi(plan);
  await Effect.runPromise(bringUp(plan, { api: fake.api, ctx }));
  const body = createBody(fake.requests, containerName(service));
  expect(body.Entrypoint).toEqual(supervisorEntrypoint(15, 10, "tini", "--"));
  expect(fake.requests.some((request) => request.path.startsWith("/images/"))).toBe(false);
});

test("an unsupervised service sends today's create request", async () => {
  const service = servicePlan({ command: "node server.mjs", extensions: {} });
  const plan = planFor(service);
  const fake = fakeApi(plan);
  await Effect.runPromise(bringUp(plan, { api: fake.api, ctx }));
  const body = createBody(fake.requests, containerName(service));
  expect(body.Entrypoint).toBeUndefined();
  expect(body.Cmd).toEqual(["sh", "-c", "node server.mjs"]);
  expect(body).not.toHaveProperty("StopSignal");
  expect(body).not.toHaveProperty("StopTimeout");
  expect(fake.requests.some((request) => request.path.startsWith("/images/"))).toBe(false);
});

test("a project-user service reads user and entrypoint from one image request", async () => {
  const service = servicePlan({
    command: "node server.mjs",
    projectUser: { name: "node", uid: 1000, gid: 1000 },
  });
  const plan = planFor(service);
  const fake = fakeApi(plan);
  await Effect.runPromise(bringUp(plan, { api: fake.api, ctx }));
  const body = createBody(fake.requests, containerName(service));
  expect(body.User).toBe("node");
  expect(body.Entrypoint).toEqual(supervisorEntrypoint(15, 10, "docker-entrypoint.sh"));
  expect(fake.requests.filter((request) => request.path.startsWith("/images/"))).toHaveLength(1);
});

test("authored entrypoint plus inherited user still issues one image request", async () => {
  const service = servicePlan({
    command: "node server.mjs",
    entrypoint: "/bin/tini",
    projectUser: { name: "node", uid: 1000, gid: 1000 },
  });
  const plan = planFor(service);
  const fake = fakeApi(plan);
  await Effect.runPromise(bringUp(plan, { api: fake.api, ctx }));
  const body = createBody(fake.requests, containerName(service));
  expect(body.User).toBe("node");
  expect(body.Entrypoint).toEqual(supervisorEntrypoint(15, 10, "/bin/tini"));
  expect(fake.requests.filter((request) => request.path.startsWith("/images/"))).toHaveLength(1);
});
