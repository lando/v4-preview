/** Ask before retention deletes snapshots; `scope` names whose snapshots they are. */
export const pruneQuestion = (input: {
  readonly count: number;
  readonly kind: string;
  readonly scope: string;
  readonly keepLatest: number;
  readonly keptPer?: string;
}) => {
  const kept = input.keepLatest === 0 ? "keep none" : `keep the latest ${input.keepLatest}`;
  const per = input.keptPer === undefined ? "" : ` per ${input.keptPer}`;
  const deletion = `Delete ${input.count} ${input.kind} ${input.count === 1 ? "snapshot" : "snapshots"}`;
  return {
    message: `${deletion} for ${input.scope} and ${kept}${per}?`,
    steps: [`${deletion} of ${input.scope}.`],
  };
};
