import type { HostMaintenanceContribution, HostUninstallInput } from "@lando/sdk/plugins";
import { HostChangeId, type HostUninstallStep } from "@lando/sdk/schema";
import { Effect } from "effect";
import {
  type ForwarderSnapshot,
  inspectForwarder,
  userForwarderHost,
  withForwarderLock,
} from "./loopback-forwarder-host.ts";
import { LOOPBACK_FORWARDER_CHANGE } from "./loopback-forwarder-plan.ts";
import { forwarderStep, removeForwarderScript } from "./loopback-forwarder-script.ts";

const ID = "loopback-forwarder";
export const REMOVE_LOOPBACK_FORWARDER = HostChangeId.make("proxy-traefik:remove-loopback-forwarder");
const RETRY = "The LaunchAgents changed after uninstall planned their removal. Rerun `lando uninstall`.";
const STATUS = {
  absent: "skipped",
  owned: "owned",
  "other-root": "user-owned",
  "missing-root": "manual",
  unmarked: "user-owned",
  malformed: "user-owned",
} as const satisfies Record<ForwarderSnapshot["ownership"], HostUninstallStep["status"]>;

export const makeLoopbackForwarderHostMaintainer = (
  makeHost = userForwarderHost,
): HostMaintenanceContribution & {
  readonly uninstall: NonNullable<HostMaintenanceContribution["uninstall"]>;
} => {
  const plan = Effect.fn("LoopbackForwarder.uninstallPlan")(
    function* (input: HostUninstallInput): Effect.fn.Return<readonly HostUninstallStep[], unknown> {
      if (input.platform !== "darwin") return [];
      const host = makeHost();
      const snapshot = yield* inspectForwarder(host, input.userDataRoot);
      const receipt = input.receipts.find(({ id }) => id === LOOPBACK_FORWARDER_CHANGE);
      return [
        {
          id: ID,
          label: "macOS loopback forwarder",
          target: snapshot.entries.map(({ agent }) => agent.path).join(", "),
          destructive: true,
          status: STATUS[snapshot.ownership],
          detail:
            snapshot.ownership === "owned"
              ? "Unload and remove the two owned LaunchAgents."
              : `LaunchAgent ownership: ${snapshot.ownership}.`,
          preserveOnKeepData: true,
          ...(receipt === undefined ? {} : { receiptId: receipt.id }),
          ...(snapshot.ownership !== "owned"
            ? {}
            : {
                change: {
                  id: REMOVE_LOOPBACK_FORWARDER,
                  owner: "@lando/proxy-traefik",
                  stage: "proxy",
                  summary: "Remove the macOS loopback forwarder",
                  reason: "This Lando install owns its LaunchAgents.",
                  consent: "standard",
                  requirement: "recommended",
                  persistent: false,
                  steps: [forwarderStep("remove", removeForwarderScript(host, snapshot, true))],
                  undo: { _tag: "none", detail: "`lando setup` can install the forwarder again." },
                },
              }),
        },
      ] satisfies readonly HostUninstallStep[];
    },
    Effect.catch(() =>
      Effect.succeed([
        {
          id: ID,
          label: "macOS loopback forwarder",
          target: "~/Library/LaunchAgents",
          destructive: true,
          status: "manual" as const,
          detail: "Unable to inspect the LaunchAgents; no files or jobs will be removed.",
          preserveOnKeepData: true,
        },
      ]),
    ),
  );

  const execute: NonNullable<HostMaintenanceContribution["uninstall"]>["execute"] = (input) => {
    if (input.platform !== "darwin") return Effect.succeed({ outcome: "skipped" });
    const host = makeHost();
    return withForwarderLock(
      host,
      Effect.gen(function* () {
        const snapshot = yield* inspectForwarder(host, input.userDataRoot);
        if (snapshot.ownership === "absent") return { outcome: "skipped" } as const;
        if (
          snapshot.ownership !== "owned" ||
          input.run === undefined ||
          input.step.change?.steps[0]?.argv[2] !== removeForwarderScript(host, snapshot, true)
        )
          return { outcome: "manual", detail: RETRY } as const;
        const result = yield* input.run.run("remove");
        if (result.exitCode === 73) return { outcome: "manual", detail: RETRY } as const;
        return result.exitCode === 0
          ? ({ outcome: "completed" } as const)
          : ({
              outcome: "failed",
              error: `LaunchAgent removal exited ${result.exitCode}. ${RETRY}`,
            } as const);
      }),
    ).pipe(Effect.catch(() => Effect.succeed({ outcome: "failed" as const, error: RETRY })));
  };
  return { id: ID, uninstall: { plan, execute } } satisfies HostMaintenanceContribution;
};
