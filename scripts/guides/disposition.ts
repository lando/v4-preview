import type { HostArchitecture, HostPlatform } from "@lando/sdk/schema";
import type { GuidePlatform } from "../../sdk/src/docs/guide-frontmatter.ts";
import type { GuideScenarioAst, GuideScenarioNode, GuideVariant } from "./model.ts";
import { resolveScenario } from "./resolve.ts";

/** The machine scenarios run on. Unlike an authored `GuidePlatform`, it always has an architecture. */
export interface GuideHost {
  readonly platform: HostPlatform;
  readonly arch: HostArchitecture;
}

const matchingGuidePlatforms = ({ platform, arch }: GuideHost): ReadonlySet<GuidePlatform> =>
  new Set(
    (platform === "wsl" ? (["wsl", "linux"] as const) : [platform]).flatMap(
      (name) => [name, `${name}-${arch}`] as const,
    ),
  );

/**
 * The compiler's skip rules for one scenario variant, shared by the generated
 * test and the affected-guide selector so both agree on what will run.
 */
interface ScenarioDisposition {
  /** Scenario layer: `scenario` (test provider) or `e2e` (live provider). */
  readonly layer: string;
  readonly tags: readonly string[];
  /** Rendered reason for the platform rule; the generated test name prints it. */
  readonly platformSkip?: string;
  readonly variantSkip?: { readonly reason: string };
  readonly authoredSkip?: { readonly reason: string };
  /** The effective skip; `undefined` means the variant runs on this host. */
  readonly skip?: { readonly kind: "platform" | "variant" | "authored"; readonly reason: string };
  /** Steps wrapped in `<Skip>`, which are reported as skipped tests. */
  readonly stepSkips: readonly { readonly stepName: string; readonly reason: string }[];
}

export const scenarioDisposition = (
  guide: GuideScenarioAst,
  scenario: GuideScenarioNode,
  requestedVariant: GuideVariant | undefined,
  host: GuideHost,
): ScenarioDisposition => {
  const resolved = resolveScenario(guide, scenario, requestedVariant);
  const variant = resolved.variant;
  const layer = scenario.layer ?? guide.frontmatter.defaultLayer ?? "scenario";
  const tags = [...new Set([...(variant?.tags ?? guide.frontmatter.tags ?? []), ...(scenario.tags ?? [])])];
  const effectivePlatforms = resolved.platforms;
  const hostPlatforms = matchingGuidePlatforms(host);
  const platformMissed =
    effectivePlatforms !== undefined &&
    effectivePlatforms.length > 0 &&
    !effectivePlatforms.some((allowed) => hostPlatforms.has(allowed));
  const platformSkip = platformMissed
    ? `skipped on ${host.platform}-${host.arch}: requires platform [${(effectivePlatforms ?? []).join(",")}]`
    : undefined;
  const skip =
    variant?.skip !== undefined
      ? { kind: "variant" as const, reason: variant.skip.reason }
      : platformSkip !== undefined
        ? { kind: "platform" as const, reason: platformSkip }
        : resolved.skipOnly
          ? { kind: "authored" as const, reason: resolved.skipReason }
          : undefined;
  return {
    layer,
    tags,
    ...(platformSkip === undefined ? {} : { platformSkip }),
    ...(variant?.skip === undefined ? {} : { variantSkip: { reason: variant.skip.reason } }),
    ...(resolved.skipOnly ? { authoredSkip: { reason: resolved.skipReason } } : {}),
    ...(skip === undefined ? {} : { skip }),
    stepSkips: resolved.skips,
  };
};
