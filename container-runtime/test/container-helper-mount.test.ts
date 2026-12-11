import { expect, test } from "bun:test";
import { AbsolutePath, type MountPlan, PortablePath } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { CONTAINER_HELPER_COMMANDS, containerHelperDelivery } from "../src/container-helper.ts";
import { prepareContainerHelperMounts } from "../src/container-helper-mount.ts";
import { commonContainerLabels } from "../src/plan.ts";
import { bringUp } from "../src/podman/bring-up.ts";
import { serviceCreateLabels } from "../src/service-create-labels.ts";
import { ctx, fakeEngine, plan, service } from "./fixtures/environment-values.ts";

const target = { os: "linux", arch: "x64" } as const;
// The profile stub, like the shims, has one stable source per architecture.
const stubSource = "/helpers/linux-x64/profile/zz-lando-service-path.sh";
const options = (digest: string) => ({
  ctx,
  helperTarget: target,
  resolveContainerHelper: () =>
    Effect.succeed({
      target,
      digest,
      path: AbsolutePath.make(`/helpers/linux-x64/${digest}/lando-container-helper`),
    }),
});

test("new helper digests share one stable command source and create identity", async () => {
  const first = await Effect.runPromise(prepareContainerHelperMounts(plan, options("a".repeat(64))));
  const next = await Effect.runPromise(prepareContainerHelperMounts(plan, options("b".repeat(64))));
  const a = first.services[service.name];
  const b = next.services[service.name];
  if (a === undefined || b === undefined) throw new TypeError("Missing fixture service");
  expect(a.mounts.find((mount) => mount.target === "/run/lando/helper")).toMatchObject({
    source: "/helpers/linux-x64",
    target: "/run/lando/helper",
    readOnly: true,
  });
  // The commands bind immutable per-architecture shims, so a helper update never
  // changes a mount source.
  for (const name of CONTAINER_HELPER_COMMANDS) {
    const target = `/usr/local/bin/${name}`;
    const mount = a.mounts.find((candidate) => candidate.target === target);
    expect(mount).toMatchObject({
      source: `/helpers/linux-x64/shims/${name}`,
      target,
      readOnly: true,
    });
    expect(b.mounts.find((candidate) => candidate.target === target)).toEqual(mount);
  }
  expect(Result.getOrThrow(commonContainerLabels(first, a))["dev.lando.create-config"]).toBe(
    Result.getOrThrow(commonContainerLabels(next, b))["dev.lando.create-config"],
  );
  expect(Result.getOrThrow(commonContainerLabels(first, a))["dev.lando.create-config"]).not.toBe(
    Result.getOrThrow(commonContainerLabels(plan, service))["dev.lando.create-config"],
  );
  expect(plan.services[service.name]?.mounts).toEqual(service.mounts);
});

test("service creation lowers the helper directory without mutating its logical plan", async () => {
  const engine = fakeEngine();
  await Effect.runPromise(bringUp(plan, { api: engine.api, ...options("a".repeat(64)) }));
  expect(engine.calls.find((request) => request.path.startsWith("/containers/create?"))?.body).toMatchObject({
    HostConfig: {
      Binds: [
        "/helpers/linux-x64:/run/lando/helper:ro",
        ...CONTAINER_HELPER_COMMANDS.map(
          (name) => `/helpers/linux-x64/shims/${name}:/usr/local/bin/${name}:ro`,
        ),
        `${stubSource}:/etc/profile.d/zz-lando-service-path.sh:ro`,
      ],
    },
  });
  expect(plan.services[service.name]?.mounts).toEqual([]);
});

test.each([
  ["user", plan],
  [
    "compose-typed",
    {
      ...plan,
      services: {
        [service.name]: { ...service, type: "compose", extensions: { ...service.extensions, compose: {} } },
      },
    },
  ],
] as const)("records the helper bind source on a %s app's create request", async (_kind, appPlan) => {
  // Given an engine that creates the service with this CLI's helper directory
  const engine = fakeEngine();
  // When the app is applied
  await Effect.runPromise(bringUp(appPlan, { api: engine.api, ...options("a".repeat(64)) }));
  // Then the request records the bind source it asked for, next to that bind
  const body = engine.calls.find((call) => call.path.startsWith("/containers/create?"))?.body;
  const hostConfig = (body as { readonly HostConfig?: { readonly Binds?: ReadonlyArray<string> } })
    ?.HostConfig;
  expect(hostConfig?.Binds).toContain("/helpers/linux-x64:/run/lando/helper:ro");
  expect((body as { readonly Labels?: Readonly<Record<string, string>> })?.Labels).toMatchObject({
    "dev.lando.helper-source": "/helpers/linux-x64",
  });
});

test("an authored dev.lando label cannot replace the helper bind source", async () => {
  // Given a service whose authored labels try to name another helper directory
  const spoofed = {
    ...plan,
    services: {
      [service.name]: {
        ...service,
        extensions: {
          ...service.extensions,
          compose: { labels: { "dev.lando.helper-source": "/spoofed/linux-x64" } },
        },
      },
    },
  };
  // When the app is applied
  const engine = fakeEngine();
  await Effect.runPromise(bringUp(spoofed, { api: engine.api, ...options("a".repeat(64)) }));
  // Then Lando's own value wins
  const body = engine.calls.find((call) => call.path.startsWith("/containers/create?"))?.body;
  expect((body as { readonly Labels?: Readonly<Record<string, string>> })?.Labels).toMatchObject({
    "dev.lando.helper-source": "/helpers/linux-x64",
  });
});

test("an authored helper-source label never reaches a container Lando gave no helper bind", () => {
  // Given a service with no helper bind whose authored labels claim one
  const spoofed = {
    ...service,
    extensions: {
      ...service.extensions,
      compose: { labels: { "dev.lando.helper-source": "/spoofed/linux-x64", keep: "me" } },
    },
  };
  // When its create labels are computed
  const labels = serviceCreateLabels(plan, spoofed).planned;
  // Then the claim is dropped and ordinary authored labels stay
  expect(Object.keys(labels)).not.toContain("dev.lando.helper-source");
  expect(labels).toMatchObject({ keep: "me" });
});

test("helper delivery resolves the executable through the digest subdirectory when present", () => {
  const digest = "c".repeat(64);
  // Digest-addressed path (the normal case for both source and compiled mode):
  // the helper lives at <arch-dir>/<digest>/lando-container-helper, so the
  // container-relative executable includes the digest segment.
  expect(
    containerHelperDelivery({
      target,
      digest,
      path: AbsolutePath.make(`/helpers/linux-x64/${digest}/lando-container-helper`),
    }),
  ).toEqual({
    source: "/helpers/linux-x64",
    target: "/run/lando/helper",
    executable: `/run/lando/helper/${digest}/lando-container-helper`,
  });
  // Non-digest path (e.g. a custom LANDO_CONTAINER_HELPER_DIR that places the binary
  // directly in the arch dir without a digest subdirectory): the executable resolves
  // at the arch-dir level.
  expect(
    containerHelperDelivery({
      target,
      digest,
      path: AbsolutePath.make("/helpers/linux-x64/lando-container-helper"),
    }).executable,
  ).toBe("/run/lando/helper/lando-container-helper");
});

test("creation refuses an unavailable helper instead of creating an unsupervised service", async () => {
  const engine = fakeEngine();
  const failure = await Effect.runPromise(bringUp(plan, { api: engine.api, ctx }).pipe(Effect.flip));
  expect(failure._tag).toBe("ProviderInternalError");
  expect(engine.calls).toEqual([]);
});

const authored = (type: MountPlan["type"], target: string): MountPlan => {
  const common = { target: PortablePath.make(target), readOnly: false, origin: "authored" as const };
  switch (type) {
    case "bind":
      return { ...common, type, source: "/host/dir", realization: "passthrough" };
    case "volume":
      return { ...common, type, store: "data" };
    case "tmpfs":
      return { ...common, type };
    case "inline":
      return { ...common, type, readOnly: true, content: "x=1\n", mode: 0o444 };
    default:
      return type satisfies never;
  }
};

const shimTargets = CONTAINER_HELPER_COMMANDS.map((name) => `/usr/local/bin/${name}`);
const helperTargets = ["/run/lando/helper", ...shimTargets, "/etc/profile.d/zz-lando-service-path.sh"];
const without = (...targets: ReadonlyArray<string>) =>
  helperTargets.filter((target) => !targets.includes(target));

const overlaps: ReadonlyArray<{
  readonly mount: MountPlan;
  readonly outcome: { readonly refused: string } | { readonly bound: ReadonlyArray<string> };
}> = [
  { mount: authored("bind", "/run/lando/helper"), outcome: { refused: "/run/lando/helper" } },
  { mount: authored("tmpfs", "/run/lando/helper/"), outcome: { refused: "/run/lando/helper" } },
  { mount: authored("volume", "/run/lando/helper/cache"), outcome: { refused: "/run/lando/helper/cache" } },
  { mount: authored("bind", "/run/lando"), outcome: { refused: "/run/lando" } },
  { mount: authored("volume", "/run"), outcome: { refused: "/run" } },
  { mount: authored("tmpfs", "/run"), outcome: { bound: helperTargets } },
  { mount: authored("bind", "/run/lando-helper"), outcome: { bound: helperTargets } },
  {
    mount: authored("bind", "/usr/local/bin/lando-drupal-scaffold"),
    outcome: { refused: "/usr/local/bin/lando-drupal-scaffold" },
  },
  { mount: authored("bind", "/usr/local/bin"), outcome: { bound: without(...shimTargets) } },
  { mount: authored("volume", "/usr/local"), outcome: { bound: without(...shimTargets) } },
  { mount: authored("bind", "/usr/local/bin/tool"), outcome: { bound: helperTargets } },
  {
    mount: authored("bind", "/etc/profile.d/zz-lando-service-path.sh"),
    outcome: { bound: without("/etc/profile.d/zz-lando-service-path.sh") },
  },
  {
    mount: authored("bind", "/etc/profile.d"),
    outcome: { bound: without("/etc/profile.d/zz-lando-service-path.sh") },
  },
  {
    mount: authored("volume", "/etc"),
    outcome: { bound: without("/etc/profile.d/zz-lando-service-path.sh") },
  },
  { mount: authored("bind", "/etc/profile.d/other.sh"), outcome: { bound: helperTargets } },
  // An inline file is a read-only bind of a private copy, so it claims its target like a bind.
  {
    mount: authored("inline", "/usr/local/bin/lando-drupal-scaffold"),
    outcome: { refused: "/usr/local/bin/lando-drupal-scaffold" },
  },
  {
    mount: authored("inline", "/etc/profile.d/zz-lando-service-path.sh"),
    outcome: { bound: without("/etc/profile.d/zz-lando-service-path.sh") },
  },
  // Exact targets compare canonically.
  {
    mount: authored("bind", "/usr/local//bin/./lando-create-project/"),
    outcome: { refused: "/usr/local//bin/./lando-create-project/" },
  },
  // A tmpfs persists nothing, so Lando's file binds still mount beneath it.
  { mount: authored("tmpfs", "/usr/local/bin"), outcome: { bound: helperTargets } },
  { mount: authored("tmpfs", "/etc/profile.d"), outcome: { bound: helperTargets } },
  { mount: authored("tmpfs", "/etc"), outcome: { bound: helperTargets } },
];

for (const { mount, outcome } of overlaps)
  test(`an authored ${mount.type} at ${mount.target} ${"refused" in outcome ? "is refused" : "keeps only uncovered helper binds"}`, async () => {
    // Given
    const input = { ...plan, services: { [service.name]: { ...service, mounts: [mount] } } };
    // When
    const result = await Effect.runPromise(
      prepareContainerHelperMounts(input, options("a".repeat(64))).pipe(Effect.result),
    );
    // Then
    if ("refused" in outcome) {
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure._tag).toBe("ProviderInternalError");
        expect(result.failure.message).toContain(outcome.refused);
      }
      return;
    }
    expect(result._tag).toBe("Success");
    if (result._tag === "Success")
      expect(
        result.success.services[service.name]?.mounts.slice(1).map((planned): string => planned.target),
      ).toEqual([...outcome.bound]);
  });
