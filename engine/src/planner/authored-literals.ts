import { committedSensitiveLiterals } from "@lando/landofile/authored-literal";
import { provenanceOf } from "@lando/landofile/provenance";
import { sha256Hex } from "@lando/sdk/digest";
import type { AppPlanBase, LoadScopedLandofile } from "@lando/sdk/schema";

export const withCommittedLiteralDigests = <Plan extends AppPlanBase>(
  plan: Plan,
  landofile: LoadScopedLandofile,
): Omit<Plan, "committedLiteralDigests"> & Pick<AppPlanBase, "committedLiteralDigests"> => {
  const committedLiteralDigests = [...committedSensitiveLiterals(landofile.document, provenanceOf(landofile))]
    .map(sha256Hex)
    .sort();
  const { committedLiteralDigests: _previous, ...current } = plan;
  return { ...current, ...(committedLiteralDigests.length === 0 ? {} : { committedLiteralDigests }) };
};
