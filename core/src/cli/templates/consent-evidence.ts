import type { TemplateConsentScope } from "@lando/engine/templates/consent-policy";
import type { TemplateConsentEvidence } from "@lando/engine/templates/consent-receipts";
import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { TemplatePolicyError } from "@lando/sdk/errors";
import { Effect } from "effect";
import type { Output, RemoteTemplate } from "./files";
import type { TemplateSourceFileDigest } from "./plan";

interface TemplateActionFingerprintRow {
  readonly path: string;
  readonly rendered: boolean;
  readonly digest: string;
  readonly byteLength: number;
}

export const templateActionFingerprint = (rows: readonly TemplateActionFingerprintRow[]): string =>
  sha256Hex(
    canonicalJson(
      [...rows]
        .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
        .map(({ path, rendered, digest, byteLength }) => ({ path, rendered, digest, byteLength })),
    ),
  );

const sourceFilesDigest = (files: readonly TemplateSourceFileDigest[]): string =>
  sha256Hex(
    canonicalJson([
      "lando-template-source-files",
      1,
      [...files]
        .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
        .map(({ path, action, digest }) => ({ path, action, digest })),
    ]),
  );

/** The private plan a remote consent scope is computed from, before projection. */
export interface RemotePlannedRun {
  readonly steps: readonly { readonly kind: string; readonly active: boolean }[];
  readonly outputs: readonly Output[];
  readonly sourceFiles: readonly TemplateSourceFileDigest[];
  readonly messages: readonly string[];
  readonly fragments: readonly unknown[];
  readonly children: ReadonlyMap<string, unknown>;
}

export const unadmitted = () =>
  new TemplatePolicyError({
    message: "The Git template plan includes actions that its files-only admission does not allow.",
    remediation: "Use a Git template whose manifest declares only questions and one files step.",
  });

export interface RemoteConsentTarget {
  readonly canonicalDestination: string;
  readonly mode: "new" | "add";
  readonly occupancy: "missing-or-empty" | "populated";
  readonly outputPrefix?: string;
}

/** Bind consent to the planned files. Fails closed unless the plan is exactly the admitted file list. */
export const remoteConsentScope = (
  template: RemoteTemplate,
  target: RemoteConsentTarget,
  plan: RemotePlannedRun,
): Effect.Effect<
  { readonly scope: TemplateConsentScope; readonly evidence: TemplateConsentEvidence | undefined },
  TemplatePolicyError
> => {
  const [step, ...otherSteps] = template.source.steps;
  const [planned, ...otherPlanned] = plan.steps;
  const prefixed = (path: string) =>
    target.outputPrefix === undefined ? path : `${target.outputPrefix}/${path}`;
  const admitted = template.files.map(({ path, rendered }) => [prefixed(path), rendered ? "render" : "copy"]);
  if (
    plan.children.size > 0 ||
    step === undefined ||
    otherSteps.length > 0 ||
    !("files" in step) ||
    step.files.directory !== "files" ||
    planned?.kind !== "files" ||
    !planned.active ||
    otherPlanned.length > 0 ||
    plan.fragments.length > 0 ||
    plan.messages.length > 0 ||
    plan.outputs.some(
      (output) =>
        output.landoOrigin !== undefined ||
        output.mode !== undefined ||
        output.replaced !== undefined ||
        output.secret !== undefined ||
        output.action === "merge",
    ) ||
    !Bun.deepEquals(
      plan.outputs.map(({ path, action }) => [path, action]),
      admitted,
    )
  )
    return Effect.fail(unadmitted());

  const rawByPath = new Map(plan.sourceFiles.map((file) => [prefixed(file.path), file]));
  if (plan.sourceFiles.length !== plan.outputs.length || rawByPath.size !== plan.outputs.length)
    return Effect.fail(unadmitted());
  const sourceFiles: TemplateSourceFileDigest[] = [];
  for (const { path, action } of plan.outputs) {
    const file = rawByPath.get(path);
    if (file === undefined || file.action !== action) return Effect.fail(unadmitted());
    sourceFiles.push(file);
  }

  const { url, commit, subdir } = template.provenance;
  const locator = subdir ? `${url}#${subdir}` : url;
  const scope: TemplateConsentScope = {
    source: {
      provenance: ["remote"],
      locator,
      revision: commit,
      runnableDigest: template.runnableDigest,
    },
    target: {
      canonicalDestination: target.canonicalDestination,
      mode: target.mode,
      occupancy: target.occupancy,
    },
    actions: { steps: [{ kind: "files" }], environments: [], hostExposures: [] },
    authority: {
      kind: "resolved",
      fingerprint: templateActionFingerprint(
        plan.outputs.map(({ path, action, content }) => ({
          path,
          rendered: action === "render",
          digest: sha256Hex(content),
          byteLength: content.byteLength,
        })),
      ),
    },
  };
  if (target.mode === "add") {
    return Effect.succeed({ scope, evidence: undefined });
  }
  const evidence: TemplateConsentEvidence = {
    kind: "files-only-source",
    provenance: template.provenance.kind,
    locator,
    revision: commit,
    runnableDigest: template.runnableDigest,
    sourceFilesDigest: sourceFilesDigest(sourceFiles),
    mode: "new",
  };
  return Effect.succeed({ scope, evidence });
};
