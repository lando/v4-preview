import { SchemaCompatibilityInputError } from "../schema-compatibility-artifacts.ts";
import type { AcceptCompatibilityOptions } from "./accept-exceptions.ts";
import {
  type BlockedFinding,
  type ExceptionReviewInput,
  type RejectedReview,
  assessExceptions,
} from "./exception-status.ts";
import {
  EXCEPTIONS_DIRECTORY,
  type ExceptionFileDelete,
  type ExceptionFileWrite,
  serializeExceptionFile,
} from "./exceptions.ts";
import type {
  CompatibilityChange,
  CompatibilityLocation,
  PersistedStateRef,
  SurfaceCompatibilityFinding,
} from "./model.ts";

interface PlannedExceptionDelete extends ExceptionFileDelete {
  readonly reason: "unchanged-since-base" | "stale-draft";
}

export interface ExceptionRewritePlan {
  /** At most the one draft. */
  readonly writes: ReadonlyArray<ExceptionFileWrite>;
  readonly deletes: ReadonlyArray<PlannedExceptionDelete>;
  /** The draft holding every change that has no review yet. */
  readonly draft: string | undefined;
  readonly blocked: ReadonlyArray<BlockedFinding>;
  readonly rejected: ReadonlyArray<RejectedReview>;
}

const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

const compareLocations = (left: CompatibilityLocation, right: CompatibilityLocation): number =>
  compareText(left.surface, right.surface) || compareText(left.path, right.path);

const persistedStateFor = (
  locations: ReadonlyArray<CompatibilityLocation>,
  options: AcceptCompatibilityOptions,
): ReadonlyArray<PersistedStateRef> | undefined => {
  const stores = [
    ...new Set(
      locations.flatMap((location) => [...(options.persistedStoresBySurface?.get(location.surface) ?? [])]),
    ),
  ].sort();
  const refs = stores.flatMap((store) => {
    const version = options.storeVersions?.[store];
    return version === undefined ? [] : [{ store, version }];
  });
  return refs.length === 0 ? undefined : refs;
};

const draftChanges = (
  findings: ReadonlyArray<SurfaceCompatibilityFinding>,
  stores: AcceptCompatibilityOptions,
): ReadonlyArray<CompatibilityChange> => {
  const groups = new Map<
    string,
    { fingerprint: string; changeKind: string; locations: CompatibilityLocation[] }
  >();
  for (const finding of findings) {
    const key = JSON.stringify([finding.fingerprint, finding.changeKind]);
    const group = groups.get(key) ?? {
      fingerprint: finding.fingerprint,
      changeKind: finding.changeKind,
      locations: [],
    };
    group.locations.push({ surface: finding.surface, path: finding.path });
    groups.set(key, group);
  }
  return [...groups.values()]
    .sort(
      (left, right) =>
        compareText(left.fingerprint, right.fingerprint) || compareText(left.changeKind, right.changeKind),
    )
    .map(({ fingerprint, changeKind, locations }) => {
      const sorted = locations.sort(compareLocations);
      const persistedState = persistedStateFor(sorted, stores);
      return {
        fingerprint,
        changeKind,
        locations: sorted,
        ...(persistedState === undefined ? {} : { persistedState }),
      };
    });
};

/**
 * The name hashes the base commit with the content, so the same change drafted
 * against another base gets another name; `-2`, `-3`, ... skip existing files.
 */
const newDraftPath = (baseCommit: string, content: string, taken: ReadonlySet<string>): string => {
  const digest = new Bun.CryptoHasher("sha256").update(`${baseCommit}\n${content}`).digest("hex");
  const stem = `${EXCEPTIONS_DIRECTORY}/${digest.slice(0, 12)}`;
  let path = `${stem}.json`;
  for (let suffix = 2; taken.has(path); suffix++) path = `${stem}-${suffix}.json`;
  return path;
};

export const planExceptionRewrite = (input: ExceptionReviewInput): ExceptionRewritePlan => {
  const assessment = assessExceptions(input);
  const [reused, ...extraDrafts] = assessment.drafts;
  const changes = draftChanges(assessment.draftable, input.stores);
  const content = serializeExceptionFile({ justification: "", changes });
  const draft =
    changes.length === 0
      ? undefined
      : (reused ?? newDraftPath(input.baseCommit, content, new Set(input.files.map((file) => file.path))));
  const writes = draft === undefined ? [] : [{ path: draft, content }];
  const staleDrafts = draft === undefined ? assessment.drafts : extraDrafts;
  const loaded = new Map(input.files.map((file) => [file.path, serializeExceptionFile(file)]));
  const planDelete = (path: string, reason: PlannedExceptionDelete["reason"]): PlannedExceptionDelete => ({
    path,
    reason,
    expected: loaded.get(path) ?? "",
  });
  const deletes = [
    ...assessment.unchanged.map((path) => planDelete(path, "unchanged-since-base")),
    ...staleDrafts.map((path) => planDelete(path, "stale-draft")),
  ];
  const overlap = writes.find((write) => deletes.some((entry) => entry.path === write.path));
  if (overlap !== undefined) {
    throw new SchemaCompatibilityInputError(`Exception rewrite would both write and delete ${overlap.path}.`);
  }
  return { writes, deletes, draft, blocked: assessment.blocked, rejected: assessment.rejected };
};
