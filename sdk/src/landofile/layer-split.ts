import { LandofileShape } from "../schema/landofile.ts";
import { resolveLayerMergeRule } from "./layer-merge-rules.ts";
import { isMergeDirective } from "./merge-directives.ts";
import { isPlainRecord } from "./record.ts";

type Mapping = Record<string, unknown>;

/**
 * Split a higher-precedence config into the part that can move below `earlier` configs and the part
 * that has to stay above them: merging `[moved, ...earlier, kept]` equals `[...earlier, config]` for
 * every subset of `earlier`.
 *
 * Only disjoint plain-map members commute. A keyed collection (even map form depends_on), whole-entry
 * map, list, scalar, or directive is one indivisible operation. Tooling inputs are ordered: moving a new
 * argument ahead of an earlier one changes its position.
 */
export const splitLayerConfig = (
  config: Readonly<Mapping>,
  earlier: readonly Readonly<Mapping>[],
  path: readonly (string | number)[] = [],
): readonly [moved: Mapping, kept: Mapping] => {
  const moved: Mapping = Object.create(null);
  const kept: Mapping = Object.create(null);
  for (const [key, value] of Object.entries(config)) {
    const prior = earlier.filter((entry) => Object.hasOwn(entry, key)).map((entry) => entry[key]);
    const at = [...path, key];
    const rule = resolveLayerMergeRule(LandofileShape, at);
    if (!prior.length) moved[key] = value;
    else if (
      isPlainRecord(value) &&
      !isMergeDirective(value) &&
      prior.every(isPlainRecord) &&
      !prior.some(isMergeDirective) &&
      !(path.length === 2 && path[0] === "tooling" && (key === "args" || key === "flags")) &&
      rule.descriptor.kind !== "keyed" &&
      !rule.replacesRecord
    ) {
      const [up, rest] = splitLayerConfig(value, prior, at);
      if (Object.keys(up).length || !Object.keys(rest).length) moved[key] = up;
      if (Object.keys(rest).length) kept[key] = rest;
    } else kept[key] = value;
  }
  return [moved, kept];
};
