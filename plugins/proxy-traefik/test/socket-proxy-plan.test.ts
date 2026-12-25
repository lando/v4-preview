import { describe, expect, test } from "bun:test";
import { ProviderId } from "@lando/sdk/schema";
import type { ProcessResult } from "@lando/sdk/services";
import { Effect, Exit } from "effect";
import { defaultAcquisitionFingerprint } from "../src/port-acquisition.ts";
import { acquisitionStateFile } from "../src/proxy-paths.ts";
import { SOCKET_HELPER_CHANGE } from "../src/socket-proxy-plan.ts";
import { approvedRouterHelper } from "./socket-helper-approval.ts";
import { GONE, config, foreignUnits, harness, installedHelper, ok } from "./socket-proxy-plan-fixture.ts";

describe("planning the router's port helper", () => {
  test.each(["none", "different engine", "same engine"] as const)(
    "a rootful engine with %s refusal evidence only plans the helper for its own refusal",
    async (evidence) => {
      const { files, paths, plan, useEngine } = harness();
      const engine = { providerId: ProviderId.make("docker"), fingerprint: "current", rootless: false };
      useEngine(engine);
      if (evidence !== "none") {
        files.set(
          acquisitionStateFile(paths),
          JSON.stringify({
            mode: "fallback",
            httpPort: 8080,
            httpsPort: 8443,
            fingerprint: defaultAcquisitionFingerprint(),
            engine: {
              providerId: engine.providerId,
              fingerprint: evidence === "same engine" ? "current" : "old",
            },
            fallbackReasons: { http: "permission-denied", https: "permission-denied" },
            refusedBy: { http: "engine", https: "engine" },
          }),
        );
      }

      const proposals = await plan();

      expect(proposals.map(({ change }) => change.id)).toEqual(
        evidence === "same engine" ? [SOCKET_HELPER_CHANGE] : [],
      );
    },
  );

  test("proposes one recommended change with the exact install script, and changes nothing", async () => {
    const { plan, elevations, files } = harness();

    const proposals = await plan();

    expect(
      proposals.map(({ change }) => [change.id, change.stage, change.consent, change.requirement]),
    ).toEqual([[SOCKET_HELPER_CHANGE, "proxy", "standard", "recommended"]]);
    const [step] = proposals[0]?.change.steps ?? [];
    expect(step?.argv.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    expect(step?.argv[2]).toContain("127.0.0.1:38080");
    expect(elevations).toEqual([]);
    expect([...files.keys()]).toEqual([]);
  });

  test.each([
    ["a helper left by a removed data root", foreignUnits(GONE), "standard"],
    ["a helper an older build left without an owner", foreignUnits(undefined), "interactive-only"],
  ] as const)("plans taking over %s", async (_name, hostFiles, consent) => {
    const proposals = await harness(hostFiles).plan();

    expect(proposals.map(({ change }) => change.consent)).toEqual([consent]);
    expect(proposals[0]?.change.summary).toContain("Take over");
  });

  test.each([undefined, "http", "https"] as const)(
    "reports a takeover only when both probes succeed (failed: %s)",
    async (failed) => {
      const { router, elevate, setup, events } = harness(foreignUnits(GONE), ok(), failed);
      const hostChanges = await Effect.runPromise(approvedRouterHelper(router, config, elevate));
      expect(Exit.isSuccess(await setup({ intent: "configure", hostChanges }))).toBe(true);
      const messages = events.filter((event) => event._tag.startsWith("message."));
      if (failed === undefined) {
        expect(messages).toMatchObject([{ _tag: "message.info", body: expect.stringContaining(GONE) }]);
      } else {
        expect(messages.filter((event) => event._tag === "message.warn")).toMatchObject([
          {
            code: "LANDO_ROUTER_HELPER_UNAVAILABLE",
            context: {
              httpPort: "8080",
              httpsPort: "8443",
              reason: `Forward probe failed: ${failed.toUpperCase()}.`,
            },
            remediation: expect.stringContaining("lando setup"),
          },
        ]);
        expect(JSON.stringify(messages)).not.toContain("Took over");
      }
    },
  );

  test("never plans replacing another data root's helper", async () => {
    expect(await harness({ ...foreignUnits("/lando/other"), "/lando/other": "dir" }).plan()).toEqual([]);
  });
});

describe("its own helper whose sockets are down", () => {
  const refused: ProcessResult = { exitCode: 4, stdout: "", stderr: "Access denied" };

  test("is planned as a repair whose root step runs only if needed", async () => {
    const [proposal] = await harness(await installedHelper()).plan();

    expect(proposal?.change.summary).toBe(
      "Repair the helper that serves ports 80 and 443 if it cannot start",
    );
    expect(proposal?.change.consent).toBe("standard");
    expect(proposal?.change.steps.map(({ when, privileged }) => [when, privileged])).toEqual([
      ["if-needed", true],
    ]);
  });

  test("an approved repair starts it through its grant and runs nothing as root when that works", async () => {
    const { router, setup, elevations, starts, elevate } = harness(await installedHelper());
    const hostChanges = await Effect.runPromise(approvedRouterHelper(router, config, elevate));

    expect(Exit.isSuccess(await setup({ intent: "configure", hostChanges }))).toBe(true);
    expect(starts.length).toBeGreaterThan(0);
    expect(elevations).toEqual([]);
  });

  test("an approved repair runs the planned script as root only when the grant refuses", async () => {
    const { router, plan, setup, elevations, elevate } = harness(await installedHelper(), refused);
    const [planned] = await plan();
    const hostChanges = await Effect.runPromise(approvedRouterHelper(router, config, elevate));

    expect(Exit.isSuccess(await setup({ intent: "configure", hostChanges }))).toBe(true);
    expect(elevations).toEqual([planned?.change.steps[0].argv.join(" ") ?? "the planned script"]);
  });

  test("app start tries only the grant, keeps the fallback ports, and names doctor --fix", async () => {
    const { setup, elevations, starts, files, events } = harness(await installedHelper(), refused);
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = events.length;
      expect(Exit.isSuccess(await setup({ intent: "ensure" }))).toBe(true);
      expect(events.slice(before).filter((e) => e._tag === "message.warn")).toMatchObject([
        {
          code: "LANDO_ROUTER_HELPER_UNAVAILABLE",
          context: { httpPort: "8080", httpsPort: "8443", reason: expect.stringContaining("code 4") },
          remediation: expect.stringContaining("lando doctor --fix"),
        },
      ]);
    }
    expect(starts).toHaveLength(2);
    expect(elevations).toEqual([]);
    const acquisition = files.get(
      acquisitionStateFile({ platform: "linux", globalAppRoot: "/lando/global" }),
    );
    expect(acquisition).not.toContain('"mode":"socket-helper"');
  });
});

describe("applying the router's port helper", () => {
  test("setup installs exactly the planned script once it is approved", async () => {
    const { router, plan, setup, elevations, elevate } = harness();
    const [planned] = await plan();
    const hostChanges = await Effect.runPromise(approvedRouterHelper(router, config, elevate));

    const exit = await setup({ intent: "configure", hostChanges });

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(elevations).toEqual([planned?.change.steps[0].argv.join(" ") ?? "a planned install"]);
  });

  test("setup without approval installs nothing", async () => {
    const { setup, elevations } = harness();

    expect(Exit.isSuccess(await setup({ intent: "configure" }))).toBe(true);
    expect(elevations).toEqual([]);
  });

  test("app start never installs the helper and names lando setup instead", async () => {
    const { router, elevations, elevate, events } = harness();
    const hostChanges = await Effect.runPromise(approvedRouterHelper(router, config, elevate));

    const exit = await Effect.runPromiseExit(
      Effect.scoped(router.setup(config, { intent: "ensure", hostChanges })),
    );

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(elevations).toEqual([]);
    expect(events.filter((e) => e._tag === "message.warn")).toMatchObject([
      {
        code: "LANDO_ROUTER_HELPER_UNAVAILABLE",
        context: { httpPort: "8080", httpsPort: "8443", reason: "setup-needed" },
        remediation: expect.stringMatching(/(?=.*\blando setup\b)(?=.*\blando doctor --fix\b)/s),
      },
    ]);
  });

  test("a helper that changed after planning is stale and nothing runs", async () => {
    const { router, host, setup, elevations, elevate } = harness();
    const hostChanges = await Effect.runPromise(approvedRouterHelper(router, config, elevate));
    for (const [path, text] of Object.entries(foreignUnits("/lando/other"))) host.set(path, text);
    host.set("/lando/other", "dir");

    expect(Exit.isSuccess(await setup({ intent: "configure", hostChanges }))).toBe(true);
    expect(elevations).toEqual([]);
  });
});
