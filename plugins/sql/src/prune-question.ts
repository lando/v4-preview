/** Ask before retention deletes snapshots; `scope` names whose snapshots they are. */
export const pruneQuestion = (input: {
  readonly count: number;
  readonly kind: string;
  readonly scope: string;
  readonly keepLatest: number;
  readonly keptPer?: string;
}): string => {
  const kept = input.keepLatest === 0 ? "keep none" : `keep the latest ${input.keepLatest}`;
  const per = input.keptPer === undefined ? "" : ` per ${input.keptPer}`;
  return `Delete ${input.count} ${input.kind} ${input.count === 1 ? "snapshot" : "snapshots"} for ${input.scope} and ${kept}${per}?`;
};
