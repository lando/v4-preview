import { test as bunTest, expect } from "bun:test";
import { mkdir, readdir, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ProviderId } from "@lando/sdk/schema";
import { Effect } from "effect";
import { makeLoopbackForwarderDoctor } from "../src/doctor-loopback-forwarder.ts";
import { forwarderAgents } from "../src/loopback-forwarder-host.ts";
import { FORWARDER_PROGRAM } from "../src/loopback-forwarder-plist.ts";
import { readAcquisitionState, writeAcquisitionState } from "../src/port-acquisition-record.ts";
import { canPreviewPorts } from "../src/port-acquisition-state.ts";
import { launchctlFixture as fixture } from "./_support/launchctl-fixture.ts";
import { forwarderFixture } from "./loopback-forwarder-fixture.ts";

const test = bunTest.skipIf(process.platform === "win32");
test("ensure falls back without writing LaunchAgents when approval is missing", async () => {
  await using temp = await fixture();
  const { plan, router, config, published } = forwarderFixture(temp.host, temp.root, {
    probeForward: () => Effect.succeed({ kind: "success" }),
  });
  const [proposal] = await Effect.runPromise(plan);
  expect(proposal?.change).toMatchObject({
    id: "proxy-traefik:install-loopback-forwarder",
    consent: "standard",
    requirement: "recommended",
    persistent: true,
    steps: [{ privileged: false }],
  });
  await Effect.runPromise(Effect.scoped(router.setup(config)));
  expect(published).toEqual([[8080, 8443]]);
  expect(await temp.jobs()).toEqual([]);
  expect(await readdir(temp.directory)).not.toContain("LaunchAgents");
});

test("rechecks ownership under one lock when two data roots approve concurrently", async () => {
  await using temp = await fixture();
  const otherRoot = join(temp.directory, "other-data");
  await mkdir(otherRoot);
  const left = forwarderFixture(temp.host, temp.root);
  const right = forwarderFixture(temp.host, otherRoot);
  const [a, b] = await Effect.runPromise(
    Effect.all([left.approve, right.approve], { concurrency: "unbounded" }),
  );
  const ids = [a, b].flatMap((run) => run.outcomes().map(({ id }) => id));
  const [id] = ids;
  if (id === undefined) throw new Error("Expected both roots to plan an install.");
  await Effect.runPromise(
    Effect.all([a.applier.apply(id).pipe(Effect.result), b.applier.apply(id).pipe(Effect.result)], {
      concurrency: "unbounded",
    }),
  );
  const outcomes = [...a.outcomes(), ...b.outcomes()];
  expect(outcomes.map(({ outcome }) => outcome).sort()).toEqual(["applied", "stale"]);
  const changed = outcomes[0]?.outcome === "applied" ? left : right;
  const other = changed === left ? right : left;
  expect(await Effect.runPromise(other.plan)).toEqual([]);
  expect(await Effect.runPromise(other.uninstall)).toEqual({ outcome: "user-owned" });
  expect(await Effect.runPromise(changed.uninstall)).toEqual({ outcome: "completed" });
});

test("refuses a changed plist after planning, without replacing its bytes", async () => {
  await using temp = await fixture();
  const client = forwarderFixture(temp.host, temp.root);
  const run = await Effect.runPromise(client.approve);
  const [planned] = run.outcomes();
  const [agent] = forwarderAgents(temp.host);
  if (planned === undefined || agent === undefined) throw new Error("Expected a forwarder plan.");
  await mkdir(temp.host.directory);
  await writeFile(agent.path, "foreign");
  expect(await Effect.runPromise(Effect.flip(run.applier.apply(planned.id)))).toMatchObject({
    _tag: "HostChangeStaleError",
  });
  expect(await Bun.file(agent.path).text()).toBe("foreign");
  expect(await temp.jobs()).toEqual([]);
});

test("does not plan a forwarder when a preferred wildcard port is occupied", async () => {
  await using temp = await fixture();
  const { plan } = forwarderFixture(temp.host, temp.root, {
    probeBind: (address, port) =>
      Effect.succeed(
        port === 80 && address === "0.0.0.0"
          ? { kind: "EADDRINUSE", code: "EADDRINUSE" }
          : port === 80 || port === 443
            ? { kind: "EACCES", code: "EACCES" }
            : { kind: "success" },
      ),
  });
  expect(await Effect.runPromise(plan)).toEqual([]);
});

test("permits another root to take over only after the stamped data root disappears", async () => {
  await using temp = await fixture();
  const left = forwarderFixture(temp.host, temp.root);
  const otherRoot = join(temp.directory, "other");
  await mkdir(otherRoot);
  const right = forwarderFixture(temp.host, otherRoot);
  const run = await Effect.runPromise(left.approve);
  const [plan] = run.outcomes();
  if (plan === undefined) throw new Error("Expected a forwarder plan.");
  await Effect.runPromise(run.applier.apply(plan.id));
  expect(await Effect.runPromise(right.plan)).toEqual([]);
  await rmdir(temp.root);
  const takeover = await Effect.runPromise(right.approve);
  expect((await Effect.runPromise(takeover.applier.apply(plan.id))).outcome).toBe("applied");
  expect(await Effect.runPromise(right.uninstall)).toEqual({ outcome: "completed" });
});

test("keeps a foreign job even when its origin path now contains an owned plist", async () => {
  await using temp = await fixture();
  const client = forwarderFixture(temp.host, temp.root);
  const run = await Effect.runPromise(client.approve);
  const [plan] = run.outcomes();
  const [agent] = forwarderAgents(temp.host);
  if (plan === undefined || agent === undefined) throw new Error("Expected a named agent and install plan.");
  await Effect.runPromise(run.applier.apply(plan.id));
  await writeFile(join(temp.directory, "jobs", agent.label), `path = ${agent.path}\n`);
  expect(await Effect.runPromise(client.uninstall)).toEqual({ outcome: "user-owned" });
  expect(await temp.jobs()).toEqual([agent.label]);
  expect(await Bun.file(agent.path).exists()).toBe(true);
});

test("reports helper mode only after both schemes forward, and stop keeps the plists", async () => {
  await using temp = await fixture();
  const client = forwarderFixture(temp.host, temp.root, {
    probeForward: (_, port) =>
      Effect.promise(async () => ({
        kind: (await temp.jobs()).length === 2 || port > 1024 ? "success" : "failure",
      })),
    onPublish: () =>
      Effect.gen(function* () {
        const selection = yield* client.router.portSelection ?? Effect.succeed(undefined);
        const jobs = yield* Effect.promise(() => temp.jobs());
        expect(selection?.mode).toBe(jobs.length === 2 ? "helper" : "fallback");
      }),
  });
  const { applier } = await Effect.runPromise(client.approve);
  await Effect.runPromise(
    Effect.scoped(client.router.setup(client.config, { intent: "configure", hostChanges: applier })),
  );
  expect(client.advertised.at(-1)).toEqual([80, 443]);
  expect((await Effect.runPromise(client.router.portSelection ?? Effect.succeed(undefined)))?.mode).toBe(
    "helper",
  );
  const doctor = makeLoopbackForwarderDoctor(
    () => ({
      ...temp.host,
      exists: (path) => (path === FORWARDER_PROGRAM ? Effect.succeed(true) : temp.host.exists(path)),
    }),
    () => Effect.promise(async () => (await temp.jobs()).length === 2),
  );
  const findings = await Effect.runPromise(
    doctor.run({
      platform: "darwin",
      userDataRoot: temp.root,
      providerId: "lando",
      env: {},
      binDir: undefined,
      stateDir: undefined,
    }),
  );
  expect(findings.map(({ name, status }) => ({ name, status }))).toEqual([
    { name: "loopback-forwarder", status: "pass" },
  ]);
  await Effect.runPromise(client.router.stop);
  expect(await temp.jobs()).toEqual([]);
  expect((await readdir(temp.host.directory)).filter((file) => file.endsWith(".plist"))).toHaveLength(2);
});

const preferredOnly = { defaultDomain: "lndo.site", router: { httpFallbacks: [], httpsFallbacks: [] } };

test.each([true, false])(
  "cold starts an installed forwarder with HTTPS forwarding success=%s",
  async (works) => {
    await using temp = await fixture();
    const engine = { providerId: ProviderId.make("docker"), fingerprint: "same-engine", rootless: true };
    const installed = forwarderFixture(temp.host, temp.root, {
      engine,
      probeForward: () => Effect.succeed({ kind: "success" }),
    });
    const { applier } = await Effect.runPromise(installed.approve);
    await Effect.runPromise(
      Effect.scoped(installed.router.setup(installed.config, { intent: "configure", hostChanges: applier })),
    );
    const { fileSystem, paths } = installed.dependencies;
    const previous = await Effect.runPromise(readAcquisitionState(fileSystem, paths));
    if (previous?.mode !== "socket-helper") throw new Error("Expected an installed forwarder record");
    for (const agent of forwarderAgents(temp.host)) {
      const result = await Effect.runPromise(
        temp.host.run(["bootout", `${temp.host.domain}/${agent.label}`]),
      );
      expect(result.exitCode).toBe(0);
    }

    const cold = forwarderFixture(temp.host, temp.root, {
      engine,
      probeForward: (_, port) => Effect.succeed({ kind: works || port !== 443 ? "success" : "failure" }),
    });
    const { fileSystem: coldFs, paths: coldPaths } = cold.dependencies;
    await Effect.runPromise(writeAcquisitionState(coldFs, coldPaths, previous));
    await Effect.runPromise(Effect.scoped(cold.router.setup(cold.config)));
    const selected = await Effect.runPromise(readAcquisitionState(coldFs, coldPaths));

    if (works) {
      expect(cold.advertised).toEqual([[80, 443]]);
      expect(cold.published).toEqual([[38080, 38443]]);
      expect(selected).toEqual(previous);
      expect(await temp.jobs()).toHaveLength(2);
    } else {
      expect(cold.advertised).toEqual([
        [80, 443],
        [8080, 8443],
      ]);
      expect(selected).toMatchObject({ mode: "fallback", httpPort: 8080, httpsPort: 8443 });
      if (selected === undefined) throw new Error("Expected fallback ports");
      expect(await Effect.runPromise(canPreviewPorts(cold.dependencies, selected, cold.config))).toBe(false);
      expect(await temp.jobs()).toEqual([]);
      expect((await readdir(temp.host.directory)).filter((file) => file.endsWith(".plist"))).toHaveLength(2);
    }
  },
  15_000,
);

test("an approved forwarder serves preferred-only router lists on 80 and 443", async () => {
  await using temp = await fixture();
  const client = forwarderFixture(temp.host, temp.root, {
    config: preferredOnly,
    probeForward: () =>
      Effect.promise(async () => ({
        kind: (await temp.jobs()).length === 2 ? "success" : "failure",
      })),
  });
  const { applier } = await Effect.runPromise(client.approve);
  await Effect.runPromise(
    Effect.scoped(client.router.setup(client.config, { intent: "configure", hostChanges: applier })),
  );

  expect(await Effect.runPromise(client.router.portSelection ?? Effect.succeed(undefined))).toMatchObject({
    mode: "helper",
    http: { port: 80, preferredPort: 80 },
    https: { port: 443, preferredPort: 443 },
  });
  expect(client.published).toEqual([
    [38080, 38443],
    [38080, 38443],
  ]);
});

for (const intent of ["ensure", "configure"] as const) {
  test(`${intent} fails closed on preferred-only ports without permission to install the forwarder`, async () => {
    await using temp = await fixture();
    const client = forwarderFixture(temp.host, temp.root, { config: preferredOnly });
    const { applier } = await Effect.runPromise(client.approve);
    const setup = client.router.setup(client.config, {
      intent,
      ...(intent === "ensure" ? { hostChanges: applier } : {}),
    });

    expect(await Effect.runPromise(Effect.flip(Effect.scoped(setup)))).toMatchObject({
      _tag: "RouterPortsExhausted",
      httpTried: [80],
      httpsTried: [443],
    });
    expect(await temp.jobs()).toEqual([]);
    expect(await readdir(temp.directory)).not.toContain("LaunchAgents");
  });
}

for (const hasFallbacks of [true, false]) {
  test(`failed HTTPS forwarding ${hasFallbacks ? "republishes the fallback pair" : "leaves preferred-only ports exhausted"}`, async () => {
    await using temp = await fixture();
    const client = forwarderFixture(temp.host, temp.root, {
      ...(hasFallbacks ? {} : { config: preferredOnly }),
      probeForward: (_, port) => Effect.succeed({ kind: port === 443 ? "failure" : "success" }),
    });
    const { applier } = await Effect.runPromise(client.approve);
    const setup = Effect.scoped(
      client.router.setup(client.config, { intent: "configure", hostChanges: applier }),
    );

    if (hasFallbacks) {
      await Effect.runPromise(setup);
      expect(client.published).toEqual([
        [38080, 38443],
        [8080, 8443],
      ]);
    } else {
      expect(await Effect.runPromise(Effect.flip(setup))).toMatchObject({ _tag: "RouterPortsExhausted" });
      expect(client.published).toEqual([[38080, 38443]]);
      expect(
        await Effect.runPromise(client.router.portSelection ?? Effect.succeed(undefined)),
      ).toBeUndefined();
    }
    expect(await temp.jobs()).toEqual([]);
    expect((await readdir(temp.host.directory)).filter((file) => file.endsWith(".plist"))).toEqual([]);
  }, 15_000);
}
