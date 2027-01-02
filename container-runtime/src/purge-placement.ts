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
import { Effect } from "effect";
import type { AppliedPlanStoreError } from "./applied-state.ts";
import type { DataRootPurgeOptions } from "./data-root-purge.ts";
import type { ProviderErrorContext } from "./engine-api.ts";
import { type RecordedClaim, forgetPurgeClaims, publicClaim, readPurgeRecords } from "./purge-records.ts";
import {
  type PurgeStorageConnection,
  type PurgeStorageProof,
  preflightPurgeStorage,
} from "./purge-storage-proof.ts";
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
 * Only a matching fingerprint verifies a claim. For Podman that fingerprint comes from the
 * storage marker; the same endpoint can reach a replacement store and is not proof of continuity.
 */
const sameEngine = (expected: EngineIdentity | undefined, current: EngineIdentity | undefined): boolean =>
  expected !== undefined && expected.fingerprint === current?.fingerprint;

const guardPurgePlacement = Effect.fn("DataRootPurge.guardPlacement")(function* (
  providerId: string,
  input: Omit<DataRootPurgeOptions, "endpoint"> & { readonly forgetEngines?: readonly string[] },
  inventory: AppliedPlanRecords,
  found: ProviderPurgePreflight,
  connection?: PurgeStorageProof,
) {
  const states = yield* openPurgeStates(providerId, input);
  const failure = (message: string, remediation: string) =>
    new ProviderUnavailableError({ providerId, operation: "uninstall.purge", message, remediation });
  const readSources = Effect.forEach(states, ({ state, pluginRoot }) =>
    inventory.list(state, pluginRoot).pipe(
      mapFailures((cause) => failure(cause.message, cause.remediation)),
      Effect.map(({ plans, unreadable }) => ({ providerId, pluginRoot, state, plans, unreadable })),
    ),
  );
  const sources = yield* readSources;
  const unreadable = sources.flatMap((source) => source.unreadable);
  const observed = connection?.observed;
  const skipped = found.kind === "skipped";
  const probed = skipped && observed?.identity !== undefined ? { probeAnswered: true as const } : {};
  // A run that could not list the engine's resources can never verify a claim: a slow daemon may
  // answer `/info` after `/_ping` timed out, and an unlisted engine may still hold every resource.
  const selected = skipped ? undefined : observed?.identity;
  const diagnosis = (failure?: PurgeProofFailure): PurgeProofFailure =>
    found.kind === "skipped"
      ? (found.proofFailure ?? { provider: providerId, probe: "connection", reason: "unavailable" })
      : (failure ?? { provider: providerId, probe: "identity", reason: "mismatch" });
  const observation = {
    ...(skipped ? { ...found, proofFailure: diagnosis(), ...probed } : found),
    ...(unreadable.length === 0 ? {} : { unreadableAppliedState: unreadable.map(({ path }) => path) }),
  };
  const waived = new Set(input.forgetEngines ?? []);

  const { claims, unattributable: unattributableRecords } = yield* readPurgeRecords(sources);
  const unverified = claims
    .filter((claim) => !sameEngine(claim.identity, selected))
    .map((claim) => ({ ...publicClaim(claim), proofFailure: diagnosis(observed?.failure) }));
  const waivedEngines = new Set(
    unverified.filter((claim) => waived.has(claim.id)).map((claim) => claim.engine),
  );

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
    const reason = skipped
      ? `Purge skipped ${found.endpoint} without listing its resources, so no recorded ${providerId} engine can be verified`
      : now === undefined
        ? `Purge reached ${found.endpoint} but could not read its engine identity, so no recorded ${providerId} engine can be verified`
        : `Purge cannot verify ${plural(groups.length, `recorded ${providerId} engine`)}`;
    const endpoints = [...new Set(groups.map((group) => group.endpoint))].join(", ");
    return `${reason}: ${summary}. Reconnect to ${endpoints} and retry, or run \`${forgetCommand(groups.map((group) => group.id))}\` to forget those records; Lando then removes nothing from that engine.`;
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

  /**
   * Prove again at execution: the connection may have moved since the plan was built, and an id the
   * preflight accepted must still name an engine this run cannot verify.
   */
  const emptyResult = (
    retained: readonly string[] = [],
    proofFailure?: PurgeProofFailure,
  ): ProviderPurgeResult => ({
    endpoint: found.endpoint,
    removed: [],
    retained,
    failed: [],
    outsideScope: 0,
    ...(proofFailure === undefined ? {} : { proofFailure }),
  });
  const recordSweep = Effect.fn("DataRootPurge.sweepRecorded")(function* () {
    const fresh = yield* readSources;
    const newlyUnreadable = fresh
      .flatMap((source) => source.unreadable)
      .filter(({ path }) => !unreadable.some((entry) => entry.path === path));
    if (newlyUnreadable.length > 0)
      return emptyResult(newlyUnreadable.map(({ path }) => `Unreadable applied state: ${path}`));
    const { claims: proven, unattributable } = yield* readPurgeRecords(fresh);
    const checked = skipped || connection === undefined ? undefined : yield* connection.read;
    const now = checked?.identity;
    // Claim ids may lengthen if new records collide; the approved fingerprint must not change.
    const isWaived = (claim: RecordedClaim) => waivedEngines.has(claim.identity.fingerprint);
    // A waiver only drops records. If the engine it named answers now, sweeping it would delete
    // resources whose records the user asked Lando to forget, so refuse before any request.
    const stale = proven.filter((claim) => isWaived(claim) && sameEngine(claim.identity, now));
    const still = proven.filter((claim) => !sameEngine(claim.identity, now));
    if (stale.length > 0) return emptyResult([staleWaiverReason(stale, still)]);
    const blocked = still.filter((claim) => !isWaived(claim));
    if (blocked.length > 0 || unattributable.length > 0)
      return emptyResult(
        [
          ...(blocked.length === 0 ? [] : [blockedReason(blocked, now)]),
          ...(unattributable.length === 0 ? [] : [unattributableReason(unattributable)]),
        ],
        blocked.length === 0 ? undefined : diagnosis(checked?.failure),
      );
    if (selected?.fingerprint !== now?.fingerprint)
      return emptyResult(
        [
          `Engine storage at ${found.endpoint} changed or could not be verified against preflight. Confirm the intended connection and rerun \`lando uninstall --purge --dry-run\`.`,
        ],
        diagnosis(checked?.failure),
      );
    const forgotten = yield* forgetPurgeClaims({
      providerId,
      claims: still,
      removeAppliedPlan: (claimState, id) =>
        inventory
          .remove(claimState, id)
          .pipe(mapFailures((cause) => failure(cause.message, cause.remediation))),
    });
    // Waiving records does not establish that an unverified but reachable store is empty.
    const result = found.kind === "reachable" ? yield* found.sweep() : emptyResult();
    const proofFailure =
      result.proofFailure ??
      (selected === undefined && result.retained.length > 0 ? diagnosis(checked?.failure) : undefined);
    return {
      ...result,
      ...(proofFailure === undefined ? {} : { proofFailure }),
      ...(forgotten.length === 0 ? {} : { forgotten }),
    } satisfies ProviderPurgeResult;
  });
  if (observation.kind === "skipped" && claims.length === 0 && unattributableRecords.length === 0)
    return observation;
  return {
    ...observation,
    ...(unverified.length === 0 ? {} : { unverifiedClaims: unverified }),
    ...(unattributableRecords.length === 0 ? {} : { unattributableRecords }),
    sweep: recordSweep,
  };
});

export const preflightRecordedPurge = Effect.fn("DataRootPurge.preflightRecorded")(function* (
  ctx: ProviderErrorContext,
  input: Omit<DataRootPurgeOptions, "endpoint">,
  inventory: AppliedPlanRecords,
  connection: Extract<ProviderPurgePreflight, { kind: "skipped" }> | PurgeStorageConnection,
) {
  if ("kind" in connection) return yield* guardPurgePlacement(ctx.providerId, input, inventory, connection);
  const proof = yield* preflightPurgeStorage(ctx, input, connection);
  return yield* guardPurgePlacement(ctx.providerId, input, inventory, proof.preflight, proof);
});
