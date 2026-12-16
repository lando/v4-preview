import { Effect } from "effect";
import { projectExposureApprovalLayer } from "../../src/project-approval/exposure.ts";

/** Let lifecycle fixtures reach their inert agent workers using only a declared fixture's scope. */
export const approvedAgentFixture = (root: string) =>
  projectExposureApprovalLayer(undefined, ({ appRoot, items }) =>
    Effect.succeed(appRoot === root && items.every(({ kind }) => kind === "agent-forwarding")),
  );
