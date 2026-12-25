import { approvedToolingFixture } from "./project-tooling-approval.ts";

/** Let lifecycle fixtures reach their inert agent workers using only a declared fixture's scope. */
export const approvedAgentFixture = (root: string) =>
  approvedToolingFixture(root, ({ kind }) => kind === "agent-forwarding");
