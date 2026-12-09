import { test as bunTest, expect } from "bun:test";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { LandoEvent } from "@lando/sdk/services";
import { Effect } from "effect";
import { makeLoopbackForwarderDoctor } from "../src/doctor-loopback-forwarder.ts";
import { type ForwarderHost, forwarderAgents } from "../src/loopback-forwarder-host.ts";
import { FORWARDER_PROGRAM, renderForwarderPlist } from "../src/loopback-forwarder-plist.ts";
import { makeTraefikRouterService } from "../src/proxy.ts";
import { acquisitionStateFile, dynamicConfigDir, routingStateFile } from "../src/proxy-paths.ts";
import { launchctlFixture } from "./_support/launchctl-fixture.ts";
import { makeHarness } from "./proxy-tls-harness.ts";

const test = bunTest.skipIf(process.platform === "win32");

const stoppedRouter = (host: ForwarderHost, root: string) => {
  const { files, dependencies } = makeHarness();
  const paths = { platform: "darwin" as const, userDataRoot: root, globalAppRoot: join(root, "global") };
  const artifacts = [
    acquisitionStateFile(paths),
    routingStateFile(paths),
    join(dynamicConfigDir(paths), "routes-test.yml"),
  ];
  for (const path of artifacts) files.set(path, "existing");
  const events: LandoEvent[] = [];
  const router = makeTraefikRouterService({
    ...dependencies,
    paths,
    loopbackForwarder: host,
    readTraefikState: () => Effect.succeed("stopped"),
    events: {
      publish: (event) =>
        Effect.sync(() => {
          events.push(event);
        }),
    },
  });
  return { router, events, remaining: () => artifacts.filter((path) => files.has(path)) };
};

const writeAgents = async (host: ForwarderHost, root: string, loaded = false) => {
  await mkdir(host.directory);
  const canonicalRoot = await Effect.runPromise(host.canonical(root));
  for (const agent of forwarderAgents(host)) {
    await writeFile(
      agent.path,
      renderForwarderPlist({
        ...agent,
        root: canonicalRoot,
        hop: agent.scheme === "http" ? 38080 : 38443,
      }),
    );
    if (loaded) {
      const result = await Effect.runPromise(host.run(["bootstrap", host.domain, agent.path]));
      expect(result.exitCode).toBe(0);
    }
  }
};

test("stop with no forwarder cleans the router without any LaunchAgent lock or launchctl call", async () => {
  await using temp = await launchctlFixture();
  const before = await readdir(temp.directory);
  let calls = 0;
  const host: ForwarderHost = {
    ...temp.host,
    run: (args) =>
      Effect.sync(() => {
        calls++;
      }).pipe(Effect.andThen(temp.host.run(args))),
  };
  const { router, remaining, events } = stoppedRouter(host, temp.root);
  await Effect.runPromise(router.stop);
  expect(remaining()).toEqual([]);
  expect(events).toEqual([]);
  expect({ calls, files: await readdir(temp.directory) }).toEqual({ calls: 0, files: before });
});

test.each(["inspect", "unload"] as const)(
  "stop cleans the router and warns when forwarder %s fails",
  async (stage) => {
    await using temp = await launchctlFixture();
    await writeAgents(temp.host, temp.root, true);
    const host =
      stage === "inspect"
        ? { ...temp.host, run: () => Effect.fail(new Error("launchctl unavailable")) }
        : {
            ...temp.host,
            shell: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "bootout failed" }),
          };
    const { router, remaining, events } = stoppedRouter(host, temp.root);
    await Effect.runPromise(router.stop);
    expect(remaining()).toEqual([]);
    expect(events.filter(({ _tag }) => _tag === "message.warn")).toMatchObject([
      {
        code: "LANDO_ROUTER_HELPER_UNAVAILABLE",
        context: { reason: "stop-failed" },
        remediation: expect.stringContaining("lando doctor"),
      },
    ]);
    expect(await temp.jobs()).toHaveLength(2);
  },
);

for (const ownership of [
  "absent",
  "unmarked",
  "malformed",
  "missing-root",
  "inactive",
  "owned",
  "other-root",
] as const) {
  test(`doctor reports the actionable forwarder finding for ${ownership}`, async () => {
    await using temp = await launchctlFixture();
    if (ownership === "unmarked" || ownership === "malformed") {
      await mkdir(temp.host.directory);
      const [agent] = forwarderAgents(temp.host);
      if (agent === undefined) throw new Error("Expected a forwarder label.");
      await writeFile(
        agent.path,
        ownership === "unmarked" ? "custom agent" : "<!-- lando-loopback-forwarder -->",
      );
    } else if (ownership === "missing-root") {
      await writeAgents(temp.host, join(temp.directory, "removed"));
    } else if (ownership === "inactive") {
      await writeAgents(temp.host, temp.root);
    } else if (ownership === "owned" || ownership === "other-root") {
      const owner = ownership === "owned" ? temp.root : join(temp.directory, "other");
      if (ownership === "other-root") await mkdir(owner);
      await writeAgents(temp.host, owner, true);
    }
    const host = {
      ...temp.host,
      exists: (path: string) => (path === FORWARDER_PROGRAM ? Effect.succeed(true) : temp.host.exists(path)),
    };
    const check = makeLoopbackForwarderDoctor(
      () => host,
      () => Effect.promise(async () => (await temp.jobs()).length === 2),
    );
    const findings = await Effect.runPromise(
      check.run({
        platform: "darwin",
        userDataRoot: temp.root,
        providerId: "lando",
        env: {},
        binDir: undefined,
        stateDir: undefined,
      }),
    );
    if (ownership === "absent" || ownership === "unmarked") {
      expect(findings).toEqual([]);
    } else {
      expect(findings).toMatchObject([
        {
          name: "loopback-forwarder",
          status: ownership === "owned" || ownership === "other-root" ? "pass" : "warn",
          context: { ownership: ownership === "inactive" ? "owned" : ownership },
        },
      ]);
      expect(findings[0]?.solutions.flatMap(({ command }) => command ?? [])).toEqual(
        ownership === "missing-root" || ownership === "inactive" ? ["lando setup"] : [],
      );
    }
  });
}
