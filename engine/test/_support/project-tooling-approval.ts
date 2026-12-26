import { realpathSync } from "node:fs";
import { Effect, Layer } from "effect";
import {
  type ApprovalRequest,
  ProjectApprovals,
  missingProjectApproval,
} from "../../src/project-approval/authorize.ts";

/** A user who approved all that the project at `root` does, or only the items that `approved` picks. */
export const approvedToolingFixture = (
  root: string,
  approved: (item: ApprovalRequest["grants"][number]["items"][number]) => boolean = () => true,
) => {
  const canonical = realpathSync(root);
  return Layer.succeed(ProjectApprovals, ({ canonicalRoot, grants }) =>
    canonicalRoot === canonical && grants.every(({ items }) => items.every(approved))
      ? Effect.void
      : Effect.fail(missingProjectApproval(canonicalRoot, [{ kind: "plan-exposure", file: root, path: [] }])),
  );
};
