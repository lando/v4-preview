import { expect, test } from "bun:test";
import { type DockerApiClient, makeRuntimeProvider } from "@lando/provider-docker";
import { AbsolutePath, AppId, type AppPlan, ProviderId, ServiceName } from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";

const name = ServiceName.make("web");
const providerId = ProviderId.make("docker");
const service = makeServicePlanFixture({
  name,
  type: "lando",
  provider: providerId,
});
const plan: AppPlan = makeAppPlanFixture({
  id: AppId.make("run-observation"),
  name: "run-observation",
  slug: "run-observation",
  root: AbsolutePath.make("/tmp/run-observation"),
  provider: providerId,
  services: { [name]: service },
});

const providerFor = (
  state: object | undefined,
  listState?: string,
  inspectStatus = 200,
  inspectExtras: object = {},
  container: { readonly id: string; readonly name: string } = { id: "c", name: "/c" },
  paths?: string[],
) => {
  const api: DockerApiClient = {
    info: Effect.succeed({}),
    request: (input) =>
      Effect.sync(() => paths?.push(input.path)).pipe(
        Effect.andThen(
          Effect.succeed({
            status: input.path.startsWith("/containers/json") ? 200 : inspectStatus,
            body: input.path.startsWith("/containers/json")
              ? JSON.stringify([
                  {
                    Id: container.id,
                    Names: [container.name],
                    Status: "Up 3 minutes",
                    ...(listState === undefined ? {} : { State: listState }),
                    Labels: { "dev.lando.app": plan.id, "dev.lando.service": name },
                  },
                ])
              : JSON.stringify({
                  Id: container.id,
                  ...inspectExtras,
                  ...(state === undefined ? {} : { State: state }),
                }),
          }),
        ),
      ),
  };
  return makeRuntimeProvider({ platform: "linux", env: {}, dockerApi: api });
};

test.each([
  ["running", "running"],
  ["paused", "paused"],
  ["restarting", "restarting"],
  ["removing", "removing"],
  ["created", "created"],
  ["exited", "exited"],
  ["dead", "dead"],
  ["unrecognized", "unknown"],
] as const)("Docker list normalizes engine state %s to %s", async (raw, expected) => {
  const provider = await Effect.runPromise(providerFor({}, raw));
  const rows = await Effect.runPromise(provider.list({ app: plan.id, kind: "user", includeUnplanned: true }));
  expect(rows.map((row) => row.status)).toEqual([expected]);
  // The list endpoint carries neither a healthcheck verdict nor an exit code.
  expect(rows[0]).not.toHaveProperty("health");
  expect(rows[0]).not.toHaveProperty("exitCode");
  expect(rows[0]).not.toHaveProperty("state");
  expect(rows[0]).not.toHaveProperty("lastStartedAt");
});

test("Docker list reports a row without a state as unknown instead of stopped", async () => {
  const provider = await Effect.runPromise(providerFor({}));
  const rows = await Effect.runPromise(provider.list({ app: plan.id, kind: "user", includeUnplanned: true }));
  expect(rows.map((row) => row.status)).toEqual(["unknown"]);
});

test.each([
  [
    { Status: "running", Health: { Status: "healthy" } },
    { status: "running", health: "healthy" },
  ],
  [
    { Status: "running", Health: { Status: "starting" } },
    { status: "running", health: "starting" },
  ],
  [{ Status: "running" }, { status: "running" }],
  [
    { Status: "exited", ExitCode: 137 },
    { status: "exited", exitCode: 137 },
  ],
  [{ Status: "dead", ExitCode: 1 }, { status: "dead" }],
  [{ Status: "paused", Health: { Status: "healthy" } }, { status: "paused" }],
  [{ Status: "created", ExitCode: 0 }, { status: "created" }],
] as const)("Docker inspect %j carries only the evidence its state allows", async (state, expected) => {
  const provider = await Effect.runPromise(providerFor(state));
  const result = await Effect.runPromise(provider.inspect({ app: plan.id, service: name, plan }));
  expect(result).toMatchObject(expected);
  expect(result).not.toHaveProperty("state");
  if (expected.status !== "running") expect(result).not.toHaveProperty("health");
  if (expected.status !== "exited") expect(result).not.toHaveProperty("exitCode");
});

test("Docker inspect reports a missing container as absent", async () => {
  const provider = await Effect.runPromise(providerFor(undefined, undefined, 404));
  const result = await Effect.runPromise(provider.inspect({ app: plan.id, service: name, plan }));
  expect(result).toMatchObject({ status: "absent", mounts: { status: "missing" } });
  expect(result).not.toHaveProperty("restartCount");
  expect(result).not.toHaveProperty("lastStartedAt");
});

test("Docker inspect reports the runtime's restart count and last start time", async () => {
  // Given a container whose inspection reports both observed facts.
  const provider = await Effect.runPromise(
    providerFor({ Status: "running", StartedAt: "2026-11-23T21:00:10.5Z" }, undefined, 200, {
      RestartCount: 4,
    }),
  );
  // When
  const result = await Effect.runPromise(provider.inspect({ app: plan.id, service: name, plan }));
  // Then
  expect(result.restartCount).toBe(4);
  expect(result.lastStartedAt?.toISOString()).toBe("2026-11-23T21:00:10.500Z");
});

test("Docker inspect omits a malformed restart count", async () => {
  // Given a container whose restart count is negative.
  const provider = await Effect.runPromise(
    providerFor({ Status: "running" }, undefined, 200, { RestartCount: -1 }),
  );
  // When
  const result = await Effect.runPromise(provider.inspect({ app: plan.id, service: name, plan }));
  // Then
  expect(result.status).toBe("running");
  expect(result).not.toHaveProperty("restartCount");
});

test("Docker list carries the mount table its inspection already read", async () => {
  // Given a container whose inspection reports a named volume and a bind mount.
  const provider = await Effect.runPromise(
    providerFor({}, undefined, 200, {
      Mounts: [
        { Type: "volume", Name: "app-data", Destination: "/var/lib/app", RW: true },
        { Type: "bind", Source: "/host/src", Destination: "/src", RW: false },
      ],
    }),
  );
  // When its row is listed.
  const [row] = await Effect.runPromise(
    provider.list({ app: plan.id, kind: "user", includeUnplanned: true }),
  );
  // Then the row proves what the container still mounts, so holder evidence need not guess.
  expect(row?.mounts).toEqual({
    status: "present",
    mounts: [
      { type: "volume", target: "/var/lib/app", source: "app-data", readOnly: false },
      { type: "bind", target: "/src", source: "/host/src", readOnly: true },
    ],
  });
});

test("Docker list inspects the listed container id, not its possibly reused name", async () => {
  // Given a container whose list row carries a different id than a reused name would resolve.
  const paths: string[] = [];
  const provider = await Effect.runPromise(
    providerFor({}, undefined, 200, {}, { id: "cid-1", name: "/reused-name" }, paths),
  );
  // When its row is listed.
  const [row] = await Effect.runPromise(
    provider.list({ app: plan.id, kind: "user", includeUnplanned: true }),
  );
  // Then the mount/publication inspection addressed the id the row reports.
  expect(row?.containerId).toBe("cid-1");
  expect(paths.at(-1)).toBe("/containers/cid-1/json");
});

test.each([
  ["running", true],
  ["exited", false],
] as const)("Docker reports a %s container created parked as parked: %p", async (listState, parked) => {
  const labels = { "dev.lando.app": plan.id, "dev.lando.service": name, "dev.lando.parked": "true" };
  const api: DockerApiClient = {
    info: Effect.succeed({}),
    request: (input) =>
      Effect.succeed({
        status: 200,
        body: input.path.startsWith("/containers/json")
          ? JSON.stringify([{ Id: "c", Names: ["/c"], State: listState, Labels: labels }])
          : JSON.stringify({ Id: "c", State: { Status: listState }, Config: { Labels: labels } }),
      }),
  };
  const provider = await Effect.runPromise(
    makeRuntimeProvider({ platform: "linux", env: {}, dockerApi: api }),
  );
  const [row] = await Effect.runPromise(
    provider.list({ app: plan.id, kind: "user", includeUnplanned: true }),
  );
  const inspected = await Effect.runPromise(provider.inspect({ app: plan.id, service: name, plan }));
  for (const observed of [row, inspected]) {
    expect(observed?.status).toBe(listState);
    expect(observed !== undefined && "parked" in observed && observed.parked === true).toBe(parked);
  }
});
