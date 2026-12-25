import { realpathSync } from "node:fs";
import { Effect } from "effect";
import { projectApprovalLayer } from "../../src/project-approval/authorize.ts";

/** Let lifecycle fixtures reach their inert agent workers using only a declared fixture's scope. */
export const approvedAgentFixture = (root: string) => {
  const canonical = realpathSync(root);
  return projectApprovalLayer(undefined, ({ appRoot, items }) =>
    Effect.succeed(appRoot === canonical && items.every(({ kind }) => kind === "agent-forwarding")),
  );
};
