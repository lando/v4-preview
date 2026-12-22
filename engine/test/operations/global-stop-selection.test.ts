import { expect, test } from "bun:test";
import {
  AbsolutePath,
  LANDO_DATA_ROOT_LABEL,
  ProviderId,
  ServiceName,
  appIdentityKey,
} from "@lando/sdk/schema";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { Effect } from "effect";
import { resolveGlobalStopSelection } from "../../src/operations/global-teardown.ts";
import { type Resolved, harness, id, root } from "./global-stop-selection-fixture.ts";

test("selected stop deduplicates requests without stopping dependencies or removing shared resources", async () => {
  // Given three active services with an explicit dependency.
  const h = harness();
  // When mail is selected repeatedly.
  const result = await h.run(["mail", "mail"]);
  // Then only mail is stopped, nothing is removed, and active sibling routes survive.
  expect(result).toEqual({
    changed: true,
    services: ["mail"],
    containers: [{ service: ServiceName.make("mail"), containerId: "mail-container", action: "stopped" }],
  });
  expect(h.stopped.map((service) => String(service.service))).toEqual(["mail"]);
  expect(h.removed).toEqual([]);
  expect(h.states.get("mail")).toBe("exited");
  expect(h.states.get("database")).toBe("running");
  expect(h.published).toEqual([["database", "sibling"]]);
});

test("selected stop stops only the exact receipted legacy global container", async () => {
  const dataRoot = AbsolutePath.make("/tmp/global-stop-fixture-state");
  const providerId = ProviderId.make("lando");
  const mail = harness()
    .observed()
    .find((service) => service.service === "mail");
  if (mail === undefined) throw new Error("Missing mail observation");
  const nativeName = "lando-global--mail";
  const local = { ...mail, nativeName, containerId: "adopted" };
  const h = harness({
    dataRoot,
    observations: [
      local,
      { ...local, containerId: "replacement" },
      { ...local, nativeName: "peer", containerId: "peer", labels: { [LANDO_DATA_ROOT_LABEL]: "/tmp/peer" } },
    ],
    ownership: {
      appRoot: root,
      ownerKey: appIdentityKey("owner", root),
      providerId,
      appIds: [id],
      members: [{ kind: "container", appId: id, nativeName, nativeId: "adopted", dataRoot }],
    },
  });

  await h.run(["mail"]);

  expect(h.stopped.map(({ containerId }) => containerId)).toEqual(["adopted"]);
  expect(h.removed).toEqual([]);
});

test("sequential selections and repeats never resurrect stopped sibling routes", async () => {
  // Given mail was already stopped through selection.
  const h = harness();
  await h.run(["mail"]);
  // When another service stops and the original selection repeats.
  await h.run(["database"]);
  const result = await h.run(["mail"]);
  // Then the repeated stop is unchanged and only the active route remains.
  expect(result).toEqual({
    changed: false,
    services: [],
    containers: [
      { service: ServiceName.make("mail"), containerId: "mail-container", action: "already-stopped" },
    ],
  });
  expect(h.stopped.map((service) => String(service.service))).toEqual(["mail", "database"]);
  expect(h.removed).toEqual([]);
  expect(h.published).toEqual([["database", "sibling"], ["sibling"], ["sibling"]]);
});

test("selected stop cannot restore explicitly disabled sibling routes from applied state", async () => {
  const h = harness({ disabled: ["database"] });
  await h.run(["mail"]);
  expect(h.published).toEqual([["sibling"]]);
  expect(h.states.get("database")).toBe("running");
});

test("selected stop retains active intent-enabled routes when their modules cannot load", async () => {
  const h = harness();
  await h.run(["mail"]);
  expect(h.published).toEqual([["database", "sibling"]]);
});

test("unreadable route policy does not block exact container stop or publish stale routes", async () => {
  const h = harness({ inventoryFailure: true });
  await expect(h.run(["mail"])).rejects.toThrow("Plugin inventory unavailable.");
  expect(h.stopped.map((service) => String(service.service))).toEqual(["mail"]);
  expect(h.states.get("database")).toBe("running");
  expect(h.published).toEqual([]);
});

test("selecting all active routes does not need desired policy evidence", async () => {
  const h = harness({ inventoryFailure: true });
  await h.run(["mail", "database", "sibling"]);
  expect(h.published).toEqual([[]]);
  expect([...h.states.values()]).toEqual(["exited", "exited", "exited"]);
});

for (const options of [{ online: false }, { missing: true }]) {
  test(`selected stop reports no stop when ${JSON.stringify(options)}`, async () => {
    // Given offline runtime or an applied service without a container.
    const h = harness(options);
    // When the absent active service is selected.
    const result = await h.run(["mail"]);
    // Then offline stop stays observational, while online stop reconciles selected routes.
    expect(result).toEqual({
      changed: false,
      services: [],
      containers: [],
    });
    expect(h.stopped).toEqual([]);
    expect(h.published).toEqual(options.online === false ? [] : [["database", "sibling"]]);
  });
}

test("unknown selection rejects the entire request before mutation", async () => {
  // Given a valid service followed by an unknown service.
  const h = harness();
  // When selection resolves.
  const result = await Effect.runPromise(
    resolveGlobalStopSelection(h.resolved, ["mail", "typo"]).pipe(Effect.provide(h.layer), Effect.result),
  );
  // Then the existing tagged error includes available services and remediation.
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "ToolingExecError",
      tool: "meta:global:stop",
      remediation: "Example: lando global:stop --service database",
    },
  });
  expect(h.removed).toEqual([]);
  expect(h.published).toEqual([]);
});

for (const requested of ["mail", "unknown"]) {
  test(`orphan selection ${requested} fails closed without removing resources`, async () => {
    // Given observed owned containers without matching applied state.
    const h = harness();
    const evidence: Resolved["evidence"] = {
      kind: "orphans",
      groups: [
        {
          appId: id,
          providerId: ProviderId.make("lando"),
          volumes: [],
          services: [
            {
              app: id,
              appRoot: root,
              providerId: ProviderId.make("lando"),
              service: ServiceName.make("mail"),
              status: "running",
              publications: { status: "unknown" },
              containerId: "orphan",
            },
          ],
        },
      ],
    };
    // When a known or unknown orphan is selected.
    const result = await Effect.runPromise(
      resolveGlobalStopSelection({ ...h.resolved, evidence }, [requested]).pipe(
        Effect.provide(h.layer),
        Effect.result,
      ),
    );
    // Then neither an unsafe stop nor whole-app teardown is attempted.
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: requested === "mail" ? "AppResolveError" : "ToolingExecError",
      },
    });
    expect(h.removed).toEqual([]);
    expect(h.published).toEqual([]);
  });
}

test("selecting every applied service stops containers and publishes an empty route set", async () => {
  // Given all global services are active.
  const h = harness();
  // When every service is explicitly selected.
  const result = await h.run(["mail", "sibling", "database"]);
  // Then even an all-service selection never falls back to destructive teardown.
  expect(result).toEqual({
    changed: true,
    services: ["sibling", "database", "mail"],
    containers: ["sibling", "database", "mail"].map((service) => ({
      service: ServiceName.make(service),
      containerId: `${service}-container`,
      action: "stopped",
    })),
  });
  expect(h.removed).toEqual([]);
  expect(h.published).toEqual([[]]);
});

// `mail`, `database` and `sibling` are recorded; the start that added `adminer` failed.
const leftover = (
  overrides: { readonly status?: "running" | "exited"; readonly dataRoot?: string } = {},
): ServiceRuntimeInfo => ({
  app: id,
  appRoot: root,
  providerId: ProviderId.make("lando"),
  service: ServiceName.make("adminer"),
  status: overrides.status ?? "running",
  containerId: "adminer-container",
  publications: { status: "unknown" },
  labels: {
    "dev.lando.app": id,
    "dev.lando.app-root": root,
    "dev.lando.service": "adminer",
    ...(overrides.dataRoot === undefined ? {} : { [LANDO_DATA_ROOT_LABEL]: overrides.dataRoot }),
  },
});

test.each([
  { status: "running", changed: true, services: ["adminer"], action: "stopped" },
  { status: "exited", changed: false, services: [], action: "already-stopped" },
] as const)(
  "selected stop reports a leftover that is $status as $action",
  async ({ status, ...expected }) => {
    const h = harness({ observations: [...harness().observed(), leftover({ status })] });
    h.states.set("adminer", status);

    const result = await h.run(["adminer"]);

    expect(result).toMatchObject({
      changed: expected.changed,
      services: [...expected.services],
      containers: [{ service: "adminer", containerId: "adminer-container", action: expected.action }],
    });
    expect(h.published).toEqual([]);
  },
);

test("selected stop refuses a name whose only container belongs to another Lando data root", async () => {
  const h = harness({ observations: [...harness().observed(), leftover({ dataRoot: "/tmp/peer" })] });

  const result = await Effect.runPromise(
    resolveGlobalStopSelection(h.resolved, ["adminer"]).pipe(Effect.provide(h.layer), Effect.result),
  );

  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ToolingExecError" } });
});

test("selected stop offers leftovers among the choices for an unknown name", async () => {
  const h = harness({ observations: [...harness().observed(), leftover()] });

  const result = await Effect.runPromise(
    resolveGlobalStopSelection(h.resolved, ["typo"]).pipe(Effect.provide(h.layer), Effect.result),
  );

  expect(result).toMatchObject({
    failure: {
      message:
        "meta:global:stop: service typo is not in the global app plan (available: adminer, database, mail, sibling).",
    },
  });
});
