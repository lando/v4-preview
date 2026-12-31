import { mapFailures } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import type {
  PluginStateStore,
  ProviderPurgeClaim,
  ProviderPurgePreflight,
  ProviderPurgeResult,
  ProviderPurgeUnattributableRecord,
} from "@lando/sdk/plugins";
import type {
  AbsolutePath,
  AppId,
  AppliedStateInventory,
  EngineIdentity,
  PurgeProofFailure,
} from "@lando/sdk/schema";
import { Cause, Effect } from "effect";
import type { AppliedPlanStoreError } from "./applied-state.ts";
import { type DataRootPurgeOptions, preflightDataRootPurge } from "./data-root-purge.ts";
import type { EngineApiClient, ProviderErrorContext } from "./engine-api.ts";
import {
  type RecordedClaim,
  forgetPurgeClaims,
  publicClaim,
  readPurgeClaims,
  readUnattributablePurgeRecords,
} from "./purge-records.ts";
import { openPurgeStates } from "./resource-ownership-records.ts";

/** The provider's own applied-state record operations, injected so purge never guesses their layout. */
export type AppliedPlanRecords = {
  readonly list: (
    state: PluginStateStore,
    root: string,
  ) => Effect.Effect<AppliedStateInventory, AppliedPlanStoreError>;
  readonly remove: (state: PluginStateStore, appId: AppId) => Effect.Effect<void, AppliedPlanStoreError>;
};

const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

const kindLabel = (kind: ProviderPurgeClaim["kind"]): string =>
  kind === "applied-plan" ? "applied plan" : "ownership inventory";

const joined = (parts: ReadonlyArray<string>): string =>
  parts.length <= 1
    ? parts.join("")
    : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1] ?? ""}`;

/** One engine's claims, however many records of it this installation wrote. */
export type EngineClaimGroup = {
  readonly id: string;
  readonly engine: string;
  readonly endpoint: string;
  readonly appRoots: readonly AbsolutePath[];
  readonly resources: number;
  readonly kinds: ReadonlyArray<ProviderPurgeClaim["kind"]>;
};

export const groupClaimsByEngine = (claims: ReadonlyArray<ProviderPurgeClaim>): EngineClaimGroup[] => {
  const groups = new Map<
    string,
    {
      readonly claim: ProviderPurgeClaim;
      readonly byRoot: Map<AbsolutePath, number>;
      readonly kinds: Set<ProviderPurgeClaim["kind"]>;
    }
  >();
  for (const claim of claims) {
    const entry = groups.get(claim.id) ?? { claim, byRoot: new Map(), kinds: new Set() };
    for (const root of claim.appRoots) {
      // An applied plan and an inventory can describe the same physical resources, so a root
      // contributes its largest claim, never their sum.
      entry.byRoot.set(root, Math.max(entry.byRoot.get(root) ?? 0, claim.resources));
    }
    entry.kinds.add(claim.kind);
    groups.set(claim.id, entry);
  }
  return [...groups.values()].map(({ claim, byRoot, kinds }) => ({
    id: claim.id,
    engine: claim.engine,
    endpoint: claim.endpoint,
    appRoots: [...byRoot.keys()],
    resources: [...byRoot.values()].reduce((total, count) => total + count, 0),
    kinds: [...kinds],
  }));
};

/**
 * One line per engine: what it holds, and the only two ways forward. Callers add their own prefix
 * so a dry run, a refusal, and a failed step read the same.
 */
export const describeEngineClaim = (group: EngineClaimGroup): string =>
  `engine ${group.id} at ${group.endpoint} (${plural(group.resources, "recorded resource")} for ${group.appRoots.join(", ")}: ${joined(group.kinds.map(kindLabel))}) cannot be verified from here`;

/** A command that works: purge needs `--yes` to act on the waiver. */
export const forgetCommand = (ids: ReadonlyArray<string>): string =>
  `lando uninstall --purge --yes ${[...new Set(ids)].map((id) => `--forget-engine ${id}`).join(" ")}`;

/**
 * A claim is verified only by the same engine fingerprint. Endpoint equality lets a per-app
 * operation reconcile, but it never proves a replacement engine inherited the old engine's data,
 * so an applied plan and an inventory group at one address share one verdict.
 */
const verifiedAgainst = (claim: RecordedClaim, current: EngineIdentity | undefined): boolean =>
  current !== undefined && claim.identity.fingerprint === current.fingerprint;

const guardPurgePlacement = Effect.fn("DataRootPurge.guardPlacement")(function* (
  providerId: string,
  input: Omit<DataRootPurgeOptions, "endpoint"> & { readonly forgetEngines?: readonly string[] },
  inventory: AppliedPlanRecords,
  found: ProviderPurgePreflight,
  current?: Effect.Effect<
    | { readonly identity: EngineIdentity; readonly failure?: never }
    | { readonly failure: PurgeProofFailure; readonly identity?: never }
  >,
) {
  const states = yield* openPurgeStates(providerId, input);
  const failure = (message: string, remediation: string) =>
    new ProviderUnavailableError({ providerId, operation: "uninstall.purge", message, remediation });
  const sources = yield* Effect.forEach(states, ({ state, pluginRoot }) =>
    inventory.list(state, pluginRoot).pipe(
      mapFailures((cause) => failure(cause.message, cause.remediation)),
      Effect.map(({ plans, unreadable }) => ({ providerId, pluginRoot, state, plans, unreadable })),
    ),
  );
  const unreadable = sources.flatMap((source) => source.unreadable);
  const observed = current === undefined ? undefined : yield* current;
  const skipped = found.kind === "skipped";
  const probed = skipped && observed?.identity !== undefined ? { probeAnswered: true as const } : {};
  const observation = {
    ...found,
    ...(unreadable.length === 0 ? {} : { unreadableAppliedState: unreadable.map(({ path }) => path) }),
    ...probed,
  };
  // A run that could not list the engine's resources can never verify a claim: a slow daemon may
  // answer `/info` after `/_ping` timed out, and an unlisted engine may still hold every resource.
  const selected = skipped ? undefined : observed?.identity;
  const diagnosis = (failure?: PurgeProofFailure): PurgeProofFailure =>
    found.kind === "skipped"
      ? (found.proofFailure ?? { provider: providerId, probe: "connection", reason: "unavailable" })
      : (failure ?? { provider: providerId, probe: "identity", reason: "mismatch" });
  const waived = new Set(input.forgetEngines ?? []);

  const recorded = readPurgeClaims(sources);
  const claims = yield* recorded;
  const unverified = claims
    .filter((claim) => !verifiedAgainst(claim, selected))
    .map((claim) => ({ ...publicClaim(claim), proofFailure: diagnosis(observed?.failure) }));
  const unattributableRecords = yield* readUnattributablePurgeRecords(sources);

  const unattributableReason = (records: ReadonlyArray<ProviderPurgeUnattributableRecord>) =>
    `Purge cannot verify ${plural(records.length, "record")} that names no engine: ${records
      .map((record) => `${record.kind} for ${record.appRoots.join(", ")}`)
      .join("; ")}. \`--forget-engine\` cannot waive ${records.length === 1 ? "it" : "them"}; run ${[
      ...new Set(records.flatMap((record) => record.appRoots)),
    ]
      .map(
        (root) =>
          `\`lando destroy --provider=${providerId} --keep-data --yes\` from ${root}, or \`lando destroy --root ${root} --provider=${providerId} --keep-data --yes\` if that folder is gone`,
      )
      .join("; ")}.`;

  const blockedReason = (targets: ReadonlyArray<RecordedClaim>, now: EngineIdentity | undefined) => {
    const groups = groupClaimsByEngine(targets.map(publicClaim));
    const summary = groups.map(describeEngineClaim).join("; ");
    // Blame the right side: an unreadable identity is not the recorded engine's failure.
    if (skipped)
      return `Purge skipped ${found.endpoint} without listing its resources, so no recorded ${providerId} engine can be verified: ${summary}.`;
    if (now === undefined)
      return `Purge reached ${found.endpoint} but could not read its engine identity, so no recorded ${providerId} engine can be verified: ${summary}.`;
    return `Purge cannot verify ${plural(groups.length, `recorded ${providerId} engine`)}: ${summary}.`;
  };
  const staleWaiverReason = (
    stale: ReadonlyArray<RecordedClaim>,
    unverified: ReadonlyArray<RecordedClaim>,
  ) => {
    const ids = [...new Set(stale.map((claim) => claim.id))].join(", ");
    const endpoints = [...new Set(stale.map((claim) => claim.endpoint))].join(", ");
    const valid = [...new Set(unverified.map((claim) => claim.id))];
    const next =
      valid.length === 0
        ? "No recorded engine needs a waiver now: rerun `lando uninstall --purge --dry-run` to confirm, then purge without `--forget-engine`."
        : `If another engine still needs one, rerun with \`${forgetCommand(valid)}\`.`;
    return `\`--forget-engine ${ids}\` no longer applies: ${endpoints} answers as the connected engine now, so its records are live and nothing was forgotten or removed for it. ${next}`;
  };
  const blockedRemediation = (targets: ReadonlyArray<RecordedClaim>) => {
    const groups = groupClaimsByEngine(targets.map(publicClaim));
    const endpoints = [...new Set(groups.map((group) => group.endpoint))].join(", ");
    return `Reconnect to ${endpoints} and retry, or run \`${forgetCommand(groups.map((group) => group.id))}\` to forget those records; Lando then removes nothing from that engine.`;
  };

  /**
   * Prove again at execution: the connection may have moved since the plan was built, and an id the
   * preflight accepted must still name an engine this run cannot verify.
   */
  const recordSweep = Effect.fn("DataRootPurge.sweepRecorded")(function* (
    sweep: () => Effect.Effect<ProviderPurgeResult, ProviderUnavailableError>,
  ) {
    const proven = yield* recorded;
    const checked = skipped || current === undefined ? undefined : yield* current;
    const now = checked?.identity;
    // A waiver only drops records. If the engine it named answers now, sweeping it would delete
    // resources whose records the user asked Lando to forget, so refuse before any request.
    const stale = proven.filter((claim) => waived.has(claim.id) && verifiedAgainst(claim, now));
    const still = proven.filter((claim) => !verifiedAgainst(claim, now));
    if (stale.length > 0)
      return {
        endpoint: found.endpoint,
        removed: [],
        retained: [staleWaiverReason(stale, still)],
        failed: [],
        outsideScope: 0,
      } satisfies ProviderPurgeResult;
    const blocked = still.filter((claim) => !waived.has(claim.id));
    if (blocked.length > 0 || unattributableRecords.length > 0)
      return {
        endpoint: found.endpoint,
        removed: [],
        ...(blocked.length > 0 && { proofFailure: diagnosis(checked?.failure) }),
        retained: [
          [
            blocked.length === 0 ? "" : `${blockedReason(blocked, now)} ${blockedRemediation(blocked)}`,
            unattributableRecords.length === 0 ? "" : unattributableReason(unattributableRecords),
          ]
            .filter((part) => part.length > 0)
            .join(" "),
        ],
        failed: [],
        outsideScope: 0,
      } satisfies ProviderPurgeResult;
    const forgotten = yield* forgetPurgeClaims({
      providerId,
      claims: still,
      removeAppliedPlan: (claimState, id) =>
        inventory
          .remove(claimState, id)
          .pipe(mapFailures((cause) => failure(cause.message, cause.remediation))),
    });
    const result = yield* sweep();
    return {
      ...result,
      ...(forgotten.length === 0 ? {} : { forgotten }),
    } satisfies ProviderPurgeResult;
  });
  if (observation.kind === "skipped" && claims.length === 0 && unattributableRecords.length === 0)
    return observation;
  const sweep =
    observation.kind === "skipped"
      ? () =>
          Effect.succeed({ endpoint: found.endpoint, removed: [], retained: [], failed: [], outsideScope: 0 })
      : observation.sweep;
  return {
    ...observation,
    ...(unverified.length === 0 ? {} : { unverifiedClaims: unverified }),
    ...(unattributableRecords.length === 0 ? {} : { unattributableRecords }),
    sweep: () => recordSweep(sweep),
  };
});

export const preflightRecordedPurge = Effect.fn("DataRootPurge.preflightRecorded")(function* (
  ctx: ProviderErrorContext,
  input: Omit<DataRootPurgeOptions, "endpoint">,
  inventory: AppliedPlanRecords,
  connection:
    | Extract<ProviderPurgePreflight, { kind: "skipped" }>
    | {
        readonly api: EngineApiClient;
        readonly endpoint: string;
        readonly identify: (info: unknown, endpoint: string) => EngineIdentity | undefined;
      },
) {
  if ("kind" in connection) return yield* guardPurgePlacement(ctx.providerId, input, inventory, connection);
  const { api, endpoint, identify } = connection;
  const found = yield* preflightDataRootPurge(api, ctx, { ...input, endpoint });
  const provider = ctx.providerId;
  const identity = Effect.gen(function* () {
    const response = yield* api.info.pipe(Effect.timeout("2 seconds"), Effect.result);
    if (response._tag === "Failure") {
      const reason = Cause.isTimeoutError(response.failure) ? "timeout" : "request-failed";
      return { failure: { provider, probe: "identity", reason } } as const;
    }
    const value = identify(response.success, endpoint);
    return value
      ? { identity: value }
      : ({ failure: { provider, probe: "identity", reason: "unreadable" } } as const);
  });
  return yield* guardPurgePlacement(provider, input, inventory, found, identity);
});
