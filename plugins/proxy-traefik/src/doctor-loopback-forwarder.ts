import type { PluginDoctorCheckContribution, PluginDoctorReport } from "@lando/sdk/plugins";
import { Effect } from "effect";
import { inspectForwarder, userForwarderHost } from "./loopback-forwarder-host.ts";
import { FORWARDER_PROGRAM } from "./loopback-forwarder-plist.ts";
import { checkForwarderResponse } from "./loopback-forwarder-readiness.ts";

const NAME = "loopback-forwarder";
const report = (
  runtimeStatus: string,
  ownership: string,
  solution?: PluginDoctorReport["solutions"][number],
): PluginDoctorReport => ({
  name: NAME,
  status: solution === undefined ? "pass" : "warn",
  severity: solution === undefined ? "info" : "warn",
  runtimeStatus,
  context: { ownership },
  solutions: solution === undefined ? [] : [solution],
});

const REVIEW = {
  kind: "manual",
  description:
    "Review the forwarder's plist files in ~/Library/LaunchAgents and their loaded jobs before changing them.",
} as const;
const setup = (description: string) => ({ kind: "manual", description, command: "lando setup" }) as const;

export const makeLoopbackForwarderDoctor = (
  host = userForwarderHost,
  probe = checkForwarderResponse,
): PluginDoctorCheckContribution => ({
  id: NAME,
  run: Effect.fn("LoopbackForwarder.doctor")(function* (input): Effect.fn.Return<
    readonly PluginDoctorReport[]
  > {
    if (input.platform !== "darwin" || input.userDataRoot === undefined) return [];
    const localHost = host();
    const snapshot = yield* inspectForwarder(localHost, input.userDataRoot).pipe(Effect.option);
    if (input.routerPortHelper === false) {
      const ownership = snapshot._tag === "Some" ? snapshot.value.ownership : "unknown";
      if (ownership === "absent" || ownership === "owned") return [];
      return [
        {
          ...report("Existing LaunchAgents were left unchanged", ownership),
          context: { ownership, portHelper: "disabled" },
        },
      ];
    }
    if (snapshot._tag === "None") return [report("Could not inspect the LaunchAgents", "unknown", REVIEW)];
    const { ownership, loaded } = snapshot.value;
    switch (ownership) {
      case "owned":
      case "other-root": {
        const serving = loaded && snapshot.value.hops !== undefined && (yield* probe(undefined));
        if (ownership === "other-root" && !serving) return [];
        const program = serving ? undefined : yield* localHost.exists(FORWARDER_PROGRAM).pipe(Effect.option);
        const finding = report(
          serving
            ? ownership === "owned"
              ? "Loaded and forwarding"
              : "Another Lando data root is forwarding"
            : program?._tag === "Some" && !program.value
              ? `The macOS forwarder program ${FORWARDER_PROGRAM} is missing`
              : loaded
                ? "Loaded but not forwarding to Traefik"
                : "Both LaunchAgents are not loaded",
          ownership,
          serving
            ? undefined
            : setup("Run `lando setup` to start or repair this install's loopback forwarder."),
        );
        return [
          {
            ...finding,
            context: {
              ...finding.context,
              ...Object.fromEntries(
                snapshot.value.entries.flatMap(({ agent, lastExitCode }) =>
                  serving || lastExitCode === undefined
                    ? []
                    : [[`${agent.scheme}LastExitCode`, String(lastExitCode)]],
                ),
              ),
            },
          },
        ];
      }
      case "absent":
      case "unmarked":
        return [];
      case "missing-root":
        return [
          report(
            "The previous Lando data root is gone",
            ownership,
            setup("Run `lando setup` to take over the loopback forwarder for this install."),
          ),
        ];
      case "malformed":
        return [
          report(
            "The LaunchAgents have mixed or malformed ownership; Lando leaves them unchanged",
            ownership,
            REVIEW,
          ),
        ];
    }
  }),
});
