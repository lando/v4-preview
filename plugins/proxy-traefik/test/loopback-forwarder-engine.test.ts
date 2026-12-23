import { test as bunTest, expect } from "bun:test";
import { readdir } from "node:fs/promises";
import { makeHostChangeApplier } from "@lando/engine/host-changes/apply";
import { service as runner } from "@lando/engine/services/process-runner";
import { ServiceStartError } from "@lando/sdk/errors";
import { PortNumber, ProviderId } from "@lando/sdk/schema";
import { Effect } from "effect";
import { forwarderAgents } from "../src/loopback-forwarder-host.ts";
import { readForwarderPlist } from "../src/loopback-forwarder-plist.ts";
import { launchctlFixture } from "./_support/launchctl-fixture.ts";
import { forwarderFixture } from "./loopback-forwarder-fixture.ts";

const test = bunTest.skipIf(process.platform === "win32");
const direct = [[80, 443]] as const;
const hops = [[38080, 38443]] as const;

test("removing the forwarder preserves an engine refusal on a different preferred port", async () => {
  await using temp = await launchctlFixture();
  const providerId = ProviderId.make("docker");
  const { router, approve, config, published } = forwarderFixture(temp.host, temp.root, {
    engine: { providerId, rootless: true },
    probeForward: () => Effect.succeed({ kind: "success" }),
    // The host can bind :781, but another container holds it inside the engine's VM.
    onPublish: ([hostPort]) =>
      hostPort === 781
        ? Effect.fail(
            new ServiceStartError({
              message: "The engine refused the preferred HTTP port",
              service: "traefik",
              operation: "start",
              providerId,
              publishRefusal: { reason: "occupied", hostPorts: [PortNumber.make(hostPort)] },
              remediation: "Select another port.",
            }),
          )
        : Effect.void,
  });
  const install = await Effect.runPromise(approve);
  await Effect.runPromise(
    Effect.scoped(router.setup(config, { intent: "configure", hostChanges: install.applier })),
  );
  expect(await temp.jobs()).toHaveLength(2);
  const before = published.length;
  const disabled = { ...config, portHelper: false, router: { httpPort: 781 } };
  const proposals = await Effect.runPromise(router.planHostChanges?.(disabled) ?? Effect.succeed([]));
  const removal = makeHostChangeApplier({
    proposals,
    approved: new Set(proposals.map(({ change }) => change.id)),
    runner,
    redact: String,
  });

  await Effect.runPromise(
    Effect.scoped(router.setup(disabled, { intent: "configure", hostChanges: removal.applier })),
  );

  expect(await temp.jobs()).toEqual([]);
  expect(published.slice(before)).toEqual([
    [781, 8443],
    [8080, 8443],
  ]);
  expect(await Effect.runPromise(router.portSelection ?? Effect.succeed(undefined))).toMatchObject({
    mode: "fallback",
    http: { preferredPort: 781, port: 8080, fallbackReason: "occupied", refusedBy: "engine" },
  });
});

test.each([
  { name: "rootful direct publication skips the approved forwarder", rootless: false, expected: direct },
  {
    name: "rootful preferred-only publication skips the approved forwarder",
    rootless: false,
    only: true,
    expected: direct,
  },
  { name: "rootless publication uses the approved forwarder", rootless: true, expected: [...hops, ...hops] },
  {
    name: "rootless preferred-only publication uses the approved forwarder",
    rootless: true,
    only: true,
    expected: [...hops, ...hops],
  },
  {
    name: "rootful refusal yields to the approved forwarder",
    rootless: false,
    refused: true,
    expected: [...direct, ...hops, ...hops],
  },
  {
    name: "rootful preferred-only refusal yields to the approved forwarder",
    rootless: false,
    only: true,
    refused: true,
    expected: [...direct, ...hops, ...hops],
  },
  {
    name: "an engine refusal of a forwarder hop advances that scheme",
    rootless: false,
    only: true,
    refused: true,
    hopRefused: true,
    expected: [...direct, ...hops, [48080, 38443], [48080, 38443]],
  },
])("$name", async (row) => {
  await using temp = await launchctlFixture();
  const useHelper = row.rootless || row.refused === true;
  const confirmed: number[] = [];
  const client = forwarderFixture(temp.host, temp.root, {
    engine: { providerId: ProviderId.make("docker"), fingerprint: "mac-engine", rootless: row.rootless },
    ...(row.only
      ? { config: { defaultDomain: "lndo.site", router: { httpFallbacks: [], httpsFallbacks: [] } } }
      : {}),
    probeTcpOpen: (_, port) =>
      Effect.sync(() => {
        confirmed.push(port);
        return true;
      }),
    probeForward: (_, port) =>
      Effect.promise(async () => ({
        kind: !useHelper || port > 1024 || (await temp.jobs()).length === 2 ? "success" : "failure",
      })),
    onPublish: ([httpPort]) =>
      (row.refused && httpPort === 80) || (row.hopRefused && httpPort === 38080)
        ? Effect.fail(
            new ServiceStartError({
              message: "The engine refused a pinned port",
              service: "traefik",
              operation: "start",
              providerId: ProviderId.make("docker"),
              publishRefusal: {
                reason: httpPort === 80 ? "permission-denied" : "occupied",
                hostPorts: [PortNumber.make(httpPort)],
              },
              remediation: "Select another port.",
            }),
          )
        : Effect.void,
  });
  const run = await Effect.runPromise(client.approve);
  await Effect.runPromise(
    Effect.scoped(client.router.setup(client.config, { intent: "configure", hostChanges: run.applier })),
  );
  expect<readonly (readonly [number, number])[]>(client.published).toEqual(row.expected);
  expect(run.outcomes().map(({ outcome }) => outcome)).toEqual([useHelper ? "applied" : "skipped"]);
  expect(await Effect.runPromise(client.router.portSelection ?? Effect.succeed(undefined))).toMatchObject({
    mode: useHelper ? "helper" : "direct",
    http: { port: 80 },
    https: { port: 443 },
  });
  if (!useHelper) {
    expect(confirmed).toEqual([80, 443]);
    expect(await readdir(temp.directory)).not.toContain("LaunchAgents");
  } else {
    const installedHops = await Promise.all(
      forwarderAgents(temp.host).map(
        async (agent) => readForwarderPlist(await Bun.file(agent.path).text(), agent)?.hop,
      ),
    );
    expect(installedHops).toEqual([row.hopRefused ? 48080 : 38080, 38443]);
    // A serving owned pair takes precedence even on a rootful engine and an explicit rescan.
    const before = client.published.length;
    await Effect.runPromise(Effect.scoped(client.router.setup(client.config, { reacquirePorts: true })));
    expect(client.published).toHaveLength(before);
  }
});
