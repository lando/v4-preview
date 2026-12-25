import { Effect } from "effect";
import type {
  AdapterContext,
  AdminCredential,
  AdminProof,
  CatalogFacts,
  CatalogObservation,
  CredentialAdapter,
  CredentialStep,
  ObservationRequest,
} from "./types.ts";

type Failure = ReturnType<AdapterContext["failure"]>;

export const createsDatabase = (delta: readonly CredentialStep[]): boolean =>
  delta.some((step) => step.members.includes("database"));

const proves = (
  adapter: Pick<CredentialAdapter, "admin" | "managed">,
  admin: AdminCredential,
  proof: AdminProof,
): Effect.Effect<boolean, Failure> => {
  switch (proof) {
    case "managed":
      return adapter.managed?.prove(admin) ?? Effect.succeed(false);
    case "administrator":
      return Effect.map(adapter.admin(admin), (verdict) => verdict === "accepted");
  }
};

/** For a family whose identity proof is a client call of its own: prove first, then read the catalog. */
export const proveThenObserve = (
  adapter: Pick<CredentialAdapter, "admin" | "managed">,
  facts: (admin: AdminCredential, request: ObservationRequest) => Effect.Effect<CatalogFacts, Failure>,
): Pick<CredentialAdapter, "observe" | "verify"> => {
  const observe = Effect.fnUntraced(function* (
    admin: AdminCredential,
    request: ObservationRequest,
  ): Effect.fn.Return<CatalogObservation, Failure> {
    if (request.proof !== undefined && !(yield* proves(adapter, admin, request.proof)))
      return { kind: "unproven" };
    return { kind: "observed", ...(yield* facts(admin, request)) };
  });
  return { observe, verify: (admin, proof) => observe(admin, { proof }) };
};

/**
 * Splits client output lines into the result set after each marker, in order. A set runs to the
 * next marker, or to the end of the output when that marker is missing; the last set runs to the
 * final line, which must be `end`, so a value there that looks like a marker cannot close it early.
 * `closed` holds only when every marker opened its set and `end` closed the last one.
 */
export const markedResultSets = (
  lines: readonly string[],
  markers: readonly string[],
  end: string,
): { readonly sets: readonly (readonly string[])[]; readonly closed: boolean } => {
  const last = lines.length - 1;
  const sets: (readonly string[])[] = [];
  let cursor = 0;
  for (const [index, marker] of markers.entries()) {
    if (lines[cursor] !== marker) break;
    const next = markers[index + 1];
    const found = next === undefined ? (lines[last] === end ? last : -1) : lines.indexOf(next, cursor + 1);
    const until = found === -1 ? lines.length : found;
    sets.push(lines.slice(cursor + 1, until));
    cursor = until;
  }
  return { sets, closed: sets.length === markers.length && cursor === last };
};
