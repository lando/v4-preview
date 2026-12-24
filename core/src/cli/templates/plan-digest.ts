import type { TemplateConsentScope } from "@lando/engine/templates/consent-policy";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import type { TemplatePlanResult } from "@lando/sdk/schema";

const planDigestPattern = /^v1:[a-f0-9]{64}$/u;

/** A secret file entry has no digest, so a plan that holds one cannot be bound. */
export type PlanDigestFile = Pick<
  Extract<TemplatePlanResult["files"][number], { readonly digest: string }>,
  "path" | "action" | "mode" | "digest" | "byteLength"
>;

interface TemplatePlanDigestBinding {
  readonly provenance: "git" | "index";
  readonly source: TemplateConsentScope["source"];
  readonly target: TemplateConsentScope["target"];
  readonly actions: TemplateConsentScope["actions"];
  readonly files: readonly PlanDigestFile[];
}

const fileBinding = ({ path, action, mode, digest, byteLength }: PlanDigestFile): PlanDigestFile => ({
  path,
  action,
  mode,
  digest,
  byteLength,
});

const byPath = (left: PlanDigestFile, right: PlanDigestFile) =>
  left.path < right.path ? -1 : left.path > right.path ? 1 : 0;

/** Opaque digest of the complete plan a reviewer approved. */
export const templatePlanDigest = (binding: TemplatePlanDigestBinding): string =>
  `v1:${sha256Hex(
    canonicalJson([
      "lando-template-approval",
      1,
      { ...binding, files: binding.files.map(fileBinding).sort(byPath) },
    ]),
  )}`;

export const isPlanDigest = (text: string): boolean => planDigestPattern.test(text);
