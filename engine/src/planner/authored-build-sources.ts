import { LandofileValidationError } from "@lando/sdk/errors";
import { type ArtifactBuildScript, type BuildGitSource, validationIssue } from "@lando/sdk/schema";
import type { ServiceBuildAcquisition } from "@lando/sdk/services";

/** Lowers one authored artifact step's git `sources` to the host acquisitions its image build copies in. */
export const authoredGitAcquisitions = (
  sources: ReadonlyArray<BuildGitSource>,
  step: number,
): ReadonlyArray<ServiceBuildAcquisition> =>
  sources.map((source, index) => ({
    kind: "git",
    url: source.git,
    ...(source.ref === undefined ? {} : { ref: source.ref }),
    contextName: `authored-git-${step}-${index + 1}`,
    destination: source.path,
  }));

const overlaps = (left: string, right: string) =>
  left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);

/** Each git source needs its own image directory; one nested in another would be copied over. */
export const authoredSourceConflict = (input: {
  readonly file: string;
  readonly serviceName: string;
  readonly artifact: ArtifactBuildScript | undefined;
}): LandofileValidationError | undefined => {
  const { artifact } = input;
  if (artifact === undefined || typeof artifact === "string") return undefined;
  const steps = Array.isArray(artifact) ? artifact : [artifact];
  const claimed: string[] = [];
  for (const [stepIndex, step] of steps.entries()) {
    if (typeof step === "string") continue;
    for (const [sourceIndex, source] of (step.sources ?? []).entries()) {
      const other = claimed.find((path) => overlaps(path, source.path));
      if (other === undefined) {
        claimed.push(source.path);
        continue;
      }
      const message = `Git source path ${source.path} overlaps ${other}, which another source already fills.`;
      const suggestion = "Give each git source its own image directory, not one inside another.";
      return new LandofileValidationError({
        message,
        file: input.file,
        remediation: suggestion,
        issues: [
          {
            ...validationIssue(
              [
                "services",
                input.serviceName,
                "build",
                "artifact",
                ...(Array.isArray(artifact) ? [stepIndex] : []),
                "sources",
                sourceIndex,
                "path",
              ],
              message,
            ),
            suggestion,
          },
        ],
      });
    }
  }
  return undefined;
};
