// `@lando/sdk/landofile` — canonical pure Landofile emit/parse (no Effect layers,
// filesystem, or CLI). `@lando/core/landofile` re-exports for in-tree writers.

export { isAssignmentMapName } from "../schema/assignment-map-names.ts";
export { EnvironmentAssignment } from "../schema/environment-input.ts";
export {
  LANDOFILE_MERGE_DIRECTIVE,
  LandofileOverride,
  LandofileReset,
} from "../schema/landofile-directive.ts";
export {
  decodeLandofileSourceValue,
  encodeLandofileSourceValue,
} from "../schema/landofile-directive-codec.ts";
export type { LandofileDecodedOverlay, LandofileOverlayInput } from "../schema/landofile-overlay.ts";
export type { ImportRefValue as ImportRef } from "../schema/landofile-reference.ts";
export { classifyAssignmentEntry } from "./assignment-entry.ts";
export {
  authoredRecipeId,
  decodeLandofileAuthoringLayer,
  isMarkedLando4,
  readLandofileFragment,
} from "./authoring-layer-decode.ts";
export { type SplitCommand, splitComposeCommand } from "./compose-command.ts";
export {
  type ComposeDisposition,
  type ComposeDispositionEntry,
  ComposeDispositionMatrixError,
  composeDispositionFor,
  composeServiceDispositions,
  composeTagDispositions,
  composeTopLevelDispositions,
} from "./compose-dispositions.ts";
export {
  compareKeyPaths,
  configTranslateOutputServices,
  declaredConfigTranslateSourceIds,
  validateConfigTranslateInput,
  validateConfigTranslateResult,
} from "./config-translate.ts";
export { directivePathProblem } from "./directive-paths.ts";
export {
  LANDOFILE_LEADING_COMMENT_BLOCKS,
  type LandofileLeadingCommentBlock,
  emitLandofileYaml,
  emitLandofileYamlEither,
} from "./emit.ts";
export { LandofileEmitError } from "./errors.ts";
export { inertLandofilePath } from "./inert-paths.ts";
export { keyValueEntryPath } from "./key-value-entries.ts";
export { type LandofileLayerValidator, decodeLandofileLayer } from "./layer-decode.ts";
export { resolveLayerMergeRule } from "./layer-merge-rules.ts";
export { assertLayerMergeCompleteness, listLayerMergeRules } from "./layer-merge-trie.ts";
export { LANDOFILE_LAYER_ORDER, landofileLayerRank } from "./layer-order.ts";
export { splitLayerConfig } from "./layer-split.ts";
export { legacyLandofileLayout, readLandofileLayout } from "./layout.ts";
export {
  LEGACY_TAGGED,
  type LegacyAliasNode,
  type LegacyDocument,
  type LegacyMappingEntry,
  type LegacyMappingNode,
  type LegacyNode,
  type LegacyParseLimits,
  type LegacyParseOptions,
  type LegacyScalarNode,
  type LegacyScalarStyle,
  type LegacySequenceNode,
  type LegacySourcePosition,
  type LegacySourceSpan,
  type LegacyTagOccurrence,
  type LegacyTagged,
  type LegacyTree,
  isLegacyTagged,
  parseLegacyLandofile,
} from "./legacy/index.ts";
export { isOlderLando4ServiceApi, legacyLandofileSignals } from "./legacy/signals.ts";
export {
  isLandofileOverride,
  isLandofileReset,
  isMergeDirective,
  override,
  reset,
} from "./merge-directives.ts";
export { normalizeEnvironmentSites } from "./normalize-environment-sites.ts";
export {
  type RouteFilterIdentity,
  isPlainRecord,
  mergeLandofiles,
  mergeValues,
  mergeValuesWithOrigins,
  routeFilterIdentity,
  routeFilterMatches,
} from "./overlay-merge.ts";
export {
  type InvalidAssignmentList,
  type ValueOrigins,
  type ValueWithOrigins,
  valueOriginAt,
  withValueOrigins,
} from "./overlay-origins.ts";
export {
  type LoadHint,
  type ParseOptions,
  landofileValueHooks,
  parseLandofile,
} from "./parser.ts";
export {
  expandRouteSchemes,
  parseRouteHostname,
  parseRoutePathPrefix,
  parseRouteShorthand,
  routeInputKey,
  routeInputObject,
  routeMatchKey,
} from "./route-input.ts";
export {
  SECRET_BINDING_SITES,
  SECRET_BINDING_SITES_SUGGESTION,
  SECRET_LOWERED_COMMAND_SITES,
  eligibleBindingPath,
  secretReferenceSite,
} from "./secret-binding-sites.ts";
export { VARIANT_EXCLUDED_FIELDS, landofilePolicyPath } from "./variant-path.ts";
