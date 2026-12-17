import { realpathSync } from "node:fs";
import { Effect } from "effect";
import { projectExposureApprovalLayer } from "../../src/project-approval/exposure.ts";

/** Let lifecycle fixtures reach their inert agent workers using only a declared fixture's scope. */
export const approvedAgentFixture = (root: string) => {
  const canonical = realpathSync(root);
  return projectExposureApprovalLayer(undefined, ({ appRoot, items }) =>
    Effect.succeed(appRoot === canonical && items.every(({ kind }) => kind === "agent-forwarding")),
  );
};
