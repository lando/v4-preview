import type { HostChange } from "@lando/sdk/schema";
import { Effect } from "effect";
import { renderTraefikFallbackConfig } from "./diagnostics.ts";
import { approvedForwarderHops } from "./loopback-forwarder-plan.ts";
import type { ForwarderHops } from "./loopback-forwarder-plist.ts";
import {
  DEFAULT_BACKEND_HTTPS_TRY_LIST,
  DEFAULT_BACKEND_HTTP_TRY_LIST,
  type EngineVerdict,
  describePortSelection,
  probeBind,
} from "./port-acquisition.ts";
import { resolveTryLists } from "./port-acquisition-helpers.ts";
import { ownedRouterPorts } from "./port-acquisition-ownership.ts";
import { type AcquisitionState, writeAcquisitionState } from "./port-acquisition-record.ts";
import { fallbackConfigFile } from "./proxy-paths.ts";
import type { PublishEngine, TraefikProxyDependencies } from "./proxy-types.ts";
import { invalidateStaleRoutingMarker } from "./status.ts";
import { tryRouterPublication } from "./try-router-publication.ts";

export const publishForwarderHops = Effect.fn("LoopbackForwarder.publishHops")(function* (
  {
    dependencies,
    engine,
    verdicts,
  }: {
    readonly dependencies: TraefikProxyDependencies;
    readonly engine: PublishEngine | undefined;
    readonly verdicts: Map<number, EngineVerdict>;
  },
  candidates:
    | { readonly approved: HostChange }
    | { readonly installed: ForwarderHops; readonly recorded: AcquisitionState | undefined },
) {
  const { fingerprint } = resolveTryLists(dependencies);
  const tryHops =
    "approved" in candidates
      ? DEFAULT_BACKEND_HTTP_TRY_LIST.flatMap((http) =>
          DEFAULT_BACKEND_HTTPS_TRY_LIST.map((https) => ({ http, https })).filter((hops) =>
            approvedForwarderHops(candidates.approved, hops),
          ),
        )
      : [candidates.installed];
  const bind = dependencies.probeBind ?? probeBind;
  for (const hops of tryHops) {
    const publishPorts = [hops.http, hops.https];
    if (publishPorts.some((port) => verdicts.has(port))) continue;
    const binds = yield* Effect.forEach(publishPorts, (port) => bind("127.0.0.1", port));
    if (binds.some(({ kind }) => kind !== "success" && kind !== "EADDRINUSE")) continue;
    const occupied = publishPorts.filter((_, index) => binds[index]?.kind === "EADDRINUSE");
    const owned = yield* ownedRouterPorts(dependencies, occupied);
    if (occupied.some((port) => !owned.has(port))) continue;

    const refused = { bind: { kind: "EACCES", code: "EACCES" }, forward: { kind: "failure" } } as const;
    const fallback = describePortSelection({ httpPort: hops.http, httpsPort: hops.https }, fingerprint, {
      http: refused,
      https: refused,
    });
    const recorded = "recorded" in candidates ? candidates.recorded : undefined;
    const stage = recorded ?? fallback;
    yield* invalidateStaleRoutingMarker(dependencies, stage);
    yield* writeAcquisitionState(dependencies.fileSystem, dependencies.paths, {
      ...stage,
      ...(engine === undefined ? {} : { engine }),
    });
    yield* dependencies.fileSystem.writeAtomic(
      fallbackConfigFile(dependencies.paths),
      renderTraefikFallbackConfig(),
    );
    if (yield* tryRouterPublication(dependencies, { fingerprint, publishPorts, speculative: [] }, verdicts)) {
      return hops;
    }
  }
});
