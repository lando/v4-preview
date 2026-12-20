import type { ForeignEngineHolding, MissingAppRoot } from "./missing-app-root-schema.ts";

export const foreignRootReason = (
  record: typeof MissingAppRoot.Type,
  foreignEngines: readonly (typeof ForeignEngineHolding.Type)[],
): string => {
  const engines = new Set<string>();
  const byProvider = new Map<string, boolean>();
  for (const { providerId, recorded, current } of foreignEngines) {
    engines.add(
      `${providerId} at ${recorded.endpoint}${current === undefined ? "" : ` (connected: ${current.endpoint})`}`,
    );
    // A holding without `current` sits beside this engine's own records for the root.
    byProvider.set(providerId, current !== undefined && (byProvider.get(providerId) ?? true));
  }
  const unverified = record.unverifiedProviders ?? [];
  const unverifiedSet = new Set<string>(unverified);
  const actionProviders = [
    ...(record.foreignOnly === true ? byProvider.keys() : new Set(record.providers)),
  ].filter((id) => !unverifiedSet.has(id));
  const steps = actionProviders.map((id, index) => {
    const foreignOnly = byProvider.get(id);
    const effect =
      foreignOnly === undefined
        ? `removes this engine's leftovers for ${id} while keeping named data volumes`
        : foreignOnly
          ? `forgets ${id}'s records; nothing is removed on that engine`
          : `removes this engine's leftovers except named data volumes and forgets the other engine's records for ${id}, which removes nothing on that engine`;
    return `${index + 1}) \`lando destroy --root ${record.root} --provider=${id} --keep-data --yes\` (${effect})`;
  });
  const stepText = steps.join("; ");
  const engineText = [...engines].join(", ");
  const unverifiedNote =
    unverified.length === 0
      ? ""
      : ` Records for this root on ${unverified.join(", ")} could not be verified: that engine did not answer or its records could not be classified. Start or reconnect it and rerun \`lando apps:gc --prune\`.`;
  if (record.foreignOnly !== true)
    return `This root is recorded on ${engineText}, and this engine still holds leftovers for it. Reconnecting cannot converge: the other engine then sees this engine's records. Run each of these, one per provider; the root keeps being reported until every one has run: ${stepText}.${unverifiedNote}`;
  if (steps.length <= 1)
    return `This root is recorded ${unverified.length === 0 ? "only " : ""}on ${engineText}. Reconnect to that engine and retry \`lando apps:gc --prune\`, or run ${stepText} to forget those records from another engine; Lando then removes nothing there.${unverifiedNote}`;
  return `This root is recorded on ${engineText}. Reconnect to those engines and retry \`lando apps:gc --prune\`, or run each of these, one per provider; the root keeps being reported until every one has run: ${stepText}.${unverifiedNote}`;
};
