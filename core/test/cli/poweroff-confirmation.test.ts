import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfirmationPrompt } from "@lando/engine/operations/confirmation-prompt";
import { ScratchAppError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, ProviderId, ServiceName, appIdentityKey } from "@lando/sdk/schema";
import type { ScratchSummary } from "@lando/sdk/services";
import { makeAppliedAppPlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { poweroffSpec } from "../../src/cli/command-specs/apps";
import { makePoweroffFixture } from "./poweroff-support";

const providerId = ProviderId.make("lando");
const unreadable = new ScratchAppError({
  operation: "list",
  message: "The scratch registry is corrupt.",
  remediation: "Repair the scratch registry.",
});

const scratch = (id: string, created = "2026-08-01T00:00:00.000Z"): ScratchSummary => ({
  id,
  app: { kind: "scratch", id: AppId.make(id), root: AbsolutePath.make(`/scratch/${id}`) },
  source: { kind: "fork" },
  mode: "full",
  created,
  status: "detached",
});

/** Powers off one running user app plus whatever the scratch list reports on each read. */
const powerOff = async (
  scratchReads: ReadonlyArray<ReadonlyArray<ScratchSummary> | ScratchAppError>,
  flags: Readonly<Record<string, unknown>>,
  answer: "accepted" | "declined" | "unavailable" = "unavailable",
) => {
  const dataRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-poweroff-confirm-")));
  const root = AbsolutePath.make(dataRoot);
  const id = AppId.make("running-app");
  await Bun.write(join(root, ".lando.yml"), "name: running-app\n");
  const asked: string[] = [];
  try {
    const fixture = await makePoweroffFixture({
      dataRoot,
      scratchReads,
      appliedPlans: [
        makeAppliedAppPlanFixture({
          id,
          name: id,
          slug: id,
          root,
          identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
          provider: providerId,
          services: {},
        }),
      ],
      services: [
        {
          app: id,
          appRoot: root,
          service: ServiceName.make("web"),
          providerId,
          status: "running",
          containerId: "container-web",
          publications: { status: "unknown" },
          labels: { "dev.lando.data-root": dataRoot },
        },
      ],
    });
    const result = await Effect.runPromise(
      (poweroffSpec.run({ flags }) as Effect.Effect<unknown, unknown>).pipe(
        Effect.provideService(ConfirmationPrompt, {
          canPresent: answer !== "unavailable",
          confirm: ({ message }) =>
            Effect.sync(() => {
              asked.push(message);
              return answer;
            }),
        }),
        Effect.result,
        Effect.provide(fixture.layer),
      ),
    );
    return { result, asked, calls: fixture.calls };
  } finally {
    await rm(dataRoot, { recursive: true, force: true });
  }
};
const destroyed = (calls: ReadonlyArray<string>) => calls.filter((call) => call.startsWith("scratch:"));

test.each(["declined", "unavailable"] as const)(
  "poweroff stops nothing when deleting scratch apps is %s",
  async (answer) => {
    const { result, asked, calls } = await powerOff([[scratch("demo-a"), scratch("demo-b")]], {}, answer);

    expect(result).toMatchObject({
      failure: {
        _tag: "CommandConfirmationError",
        commandId: "apps:poweroff",
        reason: answer === "declined" ? "declined" : "non-interactive",
        remediation: expect.stringContaining("--keep-scratch"),
        steps: expect.arrayContaining([expect.stringContaining("demo-b")]),
      },
    });
    expect(asked).toEqual([expect.stringMatching(/demo-a[\s\S]*demo-b/u)]);
    expect(calls).toEqual([]);
  },
);

test.each([
  { name: "there are no scratch apps", reads: [], flags: {} },
  { name: "scratch apps are kept", reads: [[scratch("demo")]], flags: { "keep-scratch": true } },
  { name: "yes answered", reads: [[scratch("demo")]], flags: { yes: true } },
])("poweroff asks nothing when $name", async ({ reads, flags }) => {
  const { result, asked, calls } = await powerOff(reads, flags);

  expect(result._tag).toBe("Success");
  expect(asked).toEqual([]);
  expect(calls.some((call) => call.startsWith("stop:"))).toBe(true);
  expect(destroyed(calls)).toEqual("yes" in flags ? ["scratch:demo"] : []);
});

test("poweroff deletes only the scratch apps it showed and keeps the runtime for later ones", async () => {
  const { result, calls } = await powerOff(
    [
      [scratch("shown"), scratch("reused")],
      [scratch("shown"), scratch("reused", "2026-08-02T00:00:00.000Z"), scratch("arrived")],
    ],
    {},
    "accepted",
  );

  expect(result).toMatchObject({ success: { keptScratchApps: 2, runtimeServiceStopped: false } });
  expect(destroyed(calls)).toEqual(["scratch:shown"]);
  expect(calls).not.toContain("runtime");
});

test("poweroff keeps a scratch app that appears after it found none to ask about", async () => {
  const { result, asked, calls } = await powerOff([[], [scratch("arrived")]], {});

  expect(result).toMatchObject({ success: { keptScratchApps: 1, runtimeServiceStopped: false } });
  expect({ asked, destroyed: destroyed(calls) }).toEqual({ asked: [], destroyed: [] });
});

test("poweroff stops nothing when it cannot read which scratch apps it would delete", async () => {
  const { result, asked, calls } = await powerOff([unreadable], {}, "accepted");

  expect(result).toMatchObject({
    failure: {
      _tag: "PoweroffStopError",
      apps: [],
      failures: [{ kind: "scratch", _tag: "ScratchAppError" }],
    },
  });
  expect({ asked, calls }).toEqual({ asked: [], calls: [] });
});

test("poweroff bounds the scratch apps it lists and says how many more it deletes", async () => {
  const many = Array.from({ length: 13 }, (_, index) => scratch(`demo-${String(index).padStart(2, "0")}`));
  const { asked, calls } = await powerOff([many, many], {}, "accepted");

  expect(asked[0]).toContain("13 scratch apps");
  expect(asked[0]).toContain("3 more");
  expect(asked[0]).not.toContain("demo-10");
  expect(destroyed(calls)).toHaveLength(13);
});
