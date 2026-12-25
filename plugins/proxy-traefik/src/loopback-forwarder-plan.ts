import { mapFailures } from "@lando/sdk/command-result";
import { HostChangeFailedError, HostChangeStaleError } from "@lando/sdk/errors";
import { type HostChange, HostChangeId, type HostChangeUndo } from "@lando/sdk/schema";
import type { HostChangeProposal } from "@lando/sdk/services";
import { Context, Effect } from "effect";
import { type ForwarderHost, inspectForwarder, withForwarderLock } from "./loopback-forwarder-host.ts";
import { FORWARDER_PORTS, FORWARDER_SCHEMES, type ForwarderHops } from "./loopback-forwarder-plist.ts";
import { forwarderStep, installForwarderScript, undoForwarderInstall } from "./loopback-forwarder-script.ts";
import {
  DEFAULT_BACKEND_HTTPS_TRY_LIST,
  DEFAULT_BACKEND_HTTP_TRY_LIST,
  probeBind,
} from "./port-acquisition.ts";
import { probeCurrent, resolveTryLists } from "./port-acquisition-helpers.ts";
import { PORT_HELPER_OPT_OUT_HINT } from "./port-acquisition-notices.ts";
import { ownedRouterPorts } from "./port-acquisition-ownership.ts";
import type { TraefikProxyDependencies } from "./proxy-types.ts";
import { shQuote } from "./socket-proxy-script.ts";

export const LOOPBACK_FORWARDER_CHANGE = HostChangeId.make("proxy-traefik:install-loopback-forwarder");
export const ForwarderInstallHops = Context.Reference<ForwarderHops | undefined>(
  "@lando/proxy-traefik/ForwarderInstallHops",
  { defaultValue: () => undefined },
);
export const approvedForwarderHops = (change: HostChange, hops: ForwarderHops): boolean =>
  FORWARDER_SCHEMES.every(
    (scheme) => change.details?.[`${scheme}Targets`]?.split(",").includes(String(hops[scheme])) === true,
  );

export const usesDefaultForwarderPorts = (lists: ReturnType<typeof resolveTryLists>) =>
  lists.bindAddress === "127.0.0.1" &&
  lists.httpTryList[0] === FORWARDER_PORTS.http &&
  lists.httpsTryList[0] === FORWARDER_PORTS.https;

type PlanningInput = {
  readonly dependencies: TraefikProxyDependencies;
  readonly host: ForwarderHost;
  readonly root: string;
};

const planForwarder = Effect.fnUntraced(function* ({ dependencies, host, root }: PlanningInput) {
  const lists = resolveTryLists(dependencies);
  if (!usesDefaultForwarderPorts(lists)) return undefined;
  const snapshot = yield* inspectForwarder(host, root);
  if (
    snapshot.ownership === "unmarked" ||
    snapshot.ownership === "malformed" ||
    snapshot.ownership === "other-root"
  )
    return undefined;
  const probed = yield* probeCurrent(dependencies, lists, { holders: "occupied" });
  const bind = dependencies.probeBind ?? probeBind;
  for (const scheme of FORWARDER_SCHEMES) {
    if (snapshot.entries.some(({ agent, job }) => agent.scheme === scheme && job === "loaded")) continue;
    const preferred = probed[scheme].bind;
    if (preferred.kind !== "EACCES") return undefined;
    if ((yield* bind("0.0.0.0", FORWARDER_PORTS[scheme])).kind !== "success") return undefined;
  }
  const occupied = [...Object.entries(probed.httpBinds), ...Object.entries(probed.httpsBinds)]
    .filter(([, outcome]) => outcome.kind === "EADDRINUSE")
    .map(([port]) => Number(port));
  const ownedPorts = yield* ownedRouterPorts(dependencies, occupied);
  const available = (scheme: "http" | "https", port: number) => {
    const kind = (scheme === "http" ? probed.httpBinds : probed.httpsBinds)[port]?.kind;
    return kind === "success" || (kind === "EADDRINUSE" && ownedPorts.has(port));
  };
  const http: readonly number[] = DEFAULT_BACKEND_HTTP_TRY_LIST.filter((port) => available("http", port));
  const https: readonly number[] = DEFAULT_BACKEND_HTTPS_TRY_LIST.filter((port) => available("https", port));
  const [firstHttp] = http;
  const [firstHttps] = https;
  if (firstHttp === undefined || firstHttps === undefined) return undefined;
  if (
    snapshot.ownership === "owned" &&
    snapshot.hops?.http === firstHttp &&
    snapshot.hops.https === firstHttps
  )
    return undefined;
  return {
    candidates: { http, https },
    primary: { http: firstHttp, https: firstHttps },
    snapshot,
  };
});

const stale = () =>
  new HostChangeStaleError({
    changeId: LOOPBACK_FORWARDER_CHANGE,
    reason: "The agent files, jobs, or port availability changed.",
    message: "The macOS loopback forwarder changed after setup planned it, so Lando kept its fallback ports.",
    remediation: "Run `lando setup` again to plan the change.",
  });

export const planLoopbackForwarder = Effect.fn("LoopbackForwarder.plan")(function* (
  input: PlanningInput,
): Effect.fn.Return<HostChangeProposal | undefined, unknown> {
  const plan = yield* planForwarder(input);
  if (plan === undefined) return undefined;
  const { candidates, primary, snapshot } = plan;
  const script = installForwarderScript(input.host, snapshot, candidates);
  const undo = (hops: ForwarderHops): HostChangeUndo => ({
    _tag: "steps",
    consent: "standard",
    summary: "Unload the owned jobs and remove the two LaunchAgents",
    steps: [forwarderStep("remove", undoForwarderInstall(input.host, snapshot, hops))],
  });
  return {
    change: {
      id: LOOPBACK_FORWARDER_CHANGE,
      owner: "@lando/proxy-traefik",
      stage: "proxy",
      summary:
        snapshot.ownership === "missing-root"
          ? "Take over the macOS loopback forwarder"
          : "Install the macOS loopback forwarder",
      reason: `Serve ports 80 and 443 on this Mac without administrator access. The forwarder listens only on 127.0.0.1. ${PORT_HELPER_OPT_OUT_HINT}`,
      consent: "standard",
      persistent: true,
      requirement: "recommended",
      details: { httpTargets: candidates.http.join(","), httpsTargets: candidates.https.join(",") },
      steps: [
        {
          ...forwarderStep("install", script),
          stdin: {
            summary: "The two backend ports that Traefik can publish",
            boundAt: "apply",
            verifiedBy: "Both backend ports must be available and on the approved candidate lists.",
          },
        },
      ],
      manual: `printf '%s\\n' '${primary.http} ${primary.https}' | /bin/sh -c ${shQuote(script)}`,
      undo: undo(primary),
    },
    apply: (steps) =>
      withForwarderLock(
        input.host,
        Effect.gen(function* () {
          const hops = (yield* ForwarderInstallHops) ?? primary;
          const fresh = yield* planForwarder(input).pipe(Effect.catch(() => Effect.succeed(undefined)));
          if (
            fresh === undefined ||
            !FORWARDER_SCHEMES.every(
              (scheme) =>
                candidates[scheme].includes(hops[scheme]) && fresh.candidates[scheme].includes(hops[scheme]),
            ) ||
            installForwarderScript(input.host, fresh.snapshot, candidates) !== script
          )
            return yield* stale();
          const result = yield* steps.run("install", {
            stdin: new TextEncoder().encode(`${hops.http} ${hops.https}\n`),
          });
          if (result.exitCode === 73) return yield* stale();
          if (result.exitCode !== 0)
            return yield* new HostChangeFailedError({
              changeId: LOOPBACK_FORWARDER_CHANGE,
              stepId: "install",
              message: "Could not write the macOS loopback forwarder's LaunchAgents.",
              exitCode: result.exitCode,
              remediation: "Check your LaunchAgents directory and rerun `lando setup`.",
            });
          return {
            changed: true,
            facts: { httpTarget: String(hops.http), httpsTarget: String(hops.https) },
            undo: undo(hops),
          };
        }),
      ).pipe(mapFailures((cause) => (cause._tag === "StateStoreError" ? stale() : cause))),
  };
});
