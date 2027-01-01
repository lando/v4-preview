/** Data only: the report schema and help must not load the workflow parser. */
export const jobLimits = {
  graph: { jobs: 256, needs: 256, idLength: 256 },
  expansion: {
    legs: 256,
    work: 65536,
    matrixInput: { valueNodes: 10000, valueBytes: 262144, valueDepth: 20 },
    matrixEntries: 256,
    keyLength: 256,
    stringLength: 16384,
    maxParallel: 256,
    localSlots: 4,
    timeoutMinutes: 360,
  },
  outputs: { names: 256, nameLength: 256, valueLength: 16384, totalLength: 262144 },
} as const;

export const unsupportedFeatures = [
  {
    feature: "concurrency",
    assessment: "unsupported",
    refusal: "unsupported-concurrency",
    remediation: "Local planning does not model concurrency groups or cancellation of in-progress runs.",
  },
  {
    feature: "environment",
    assessment: "unsupported",
    refusal: "unsupported-environment",
    remediation:
      "Local planning does not model deployment environments, their protection rules, or approvals.",
  },
  {
    feature: "snapshot",
    assessment: "unsupported",
    refusal: "unsupported-snapshot",
    remediation: "Local planning does not model custom runner image snapshots.",
  },
  {
    feature: "oidc-token",
    assessment: "unsupported",
    refusal: "unsupported-oidc",
    remediation: "This permission grants an OpenID Connect token, which only GitHub can issue.",
  },
  {
    feature: "reusable-workflow",
    assessment: "unsupported",
    refusal: "unsupported-reusable-workflow",
    remediation: "Local planning does not fetch or expand reusable workflows.",
  },
  {
    feature: "composite-action",
    assessment: "unsupported",
    refusal: "unsupported-composite-expansion",
    remediation: "Local execution does not expand composite actions.",
  },
  {
    feature: "step-kind",
    assessment: "unsupported",
    refusal: "unsupported-step-kind",
    remediation: "Only `run` and `uses` steps are modeled locally.",
  },
] as const;
export type FeatureId = (typeof unsupportedFeatures)[number]["feature"];

// Only these keys may come from runs.using in a verified action manifest.
const verifiedActionKinds = {
  node20: { kind: "node20", lifecycle: "external-facts-required" },
  node24: { kind: "node24", lifecycle: "external-facts-required" },
  docker: { kind: "docker", lifecycle: "external-facts-required" },
  composite: { feature: "composite-action" },
} as const;
export const isActionRuntime = (value: string): value is keyof typeof verifiedActionKinds =>
  Object.hasOwn(verifiedActionKinds, value);

/** These are offline scheduling decisions. No action kind can execute here. */
export const actionRegistry = {
  script: { kind: "script", lifecycle: "external-facts-required" },
  "metadata-deferred": { kind: "metadata-deferred", lifecycle: "external-facts-required" },
  ...verifiedActionKinds,
  "reusable-workflow": { feature: "reusable-workflow" },
} as const;
type ActionDecision = (typeof actionRegistry)[keyof typeof actionRegistry];
export type PlannedAction = Extract<ActionDecision, { kind: string }>;
