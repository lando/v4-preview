import { realpath, stat } from "node:fs/promises";
import { HostApprovalRequiredError } from "@lando/sdk/errors";
import { typeScriptApproval, writeApproval } from "./approval-text.ts";

const approvalCapability = Symbol("project TypeScript evaluation");

export interface ApprovedTypeScriptEvaluation {
  readonly [approvalCapability]: true;
}

interface ReviewedSource {
  readonly appRoot: string;
  readonly filePath: string;
  readonly content: string;
}

export const typeScriptApprovalRequired = ({
  appRoot,
  filePath,
}: Pick<ReviewedSource, "appRoot" | "filePath">) =>
  new HostApprovalRequiredError({
    appRoot,
    items: [writeApproval(typeScriptApproval(filePath))],
    message: "Lando cannot verify an approved TypeScript evaluation snapshot.",
    remediation: "Review the selected project configuration and approve it from its current root.",
  });

const directoryIdentity = async (requestedRoot: string) => {
  const root = await realpath(requestedRoot);
  const info = await stat(root, { bigint: true });
  if (!info.isDirectory()) throw new Error("The project root is no longer a directory");
  return { root, device: info.dev, inode: info.ino };
};

const rootPinBrand = Symbol("TypeScript evaluation root pin");
type RootPin = { readonly [rootPinBrand]: true };
const roots = new WeakMap<RootPin, { readonly requested: string; readonly verify: () => Promise<boolean> }>();

export const pinTypeScriptEvaluationRoot = async (appRoot: string) => {
  const pin = await directoryIdentity(appRoot);
  const capability = Object.freeze({ [rootPinBrand]: true as const });
  roots.set(capability, {
    requested: appRoot,
    verify: async () => {
      const observed = await directoryIdentity(appRoot);
      return observed.root === pin.root && observed.device === pin.device && observed.inode === pin.inode;
    },
  });
  return capability;
};

const approvals = new WeakMap<
  ApprovedTypeScriptEvaluation,
  ReviewedSource & {
    readonly javascript: string;
    readonly verifyRoot: () => Promise<boolean>;
  }
>();

/** Private mint used only by the source loader after the project approval policy succeeds. */
export const mintTypeScriptEvaluation = async (
  source: ReviewedSource,
  javascript: string,
  rootPin: RootPin,
): Promise<ApprovedTypeScriptEvaluation> => {
  const root = roots.get(rootPin);
  if (root?.requested !== source.appRoot || !(await root.verify()))
    throw new Error("The project root changed during TypeScript approval");
  const capability = Object.freeze({ [approvalCapability]: true as const });
  approvals.set(capability, { ...source, javascript, verifyRoot: root.verify });
  return capability;
};

export const reviewedTypeScriptEvaluation = (
  capability: ApprovedTypeScriptEvaluation | undefined,
  source: ReviewedSource,
) => {
  if (capability === undefined || typeof capability !== "object" || capability === null) return undefined;
  const approved = approvals.get(capability);
  return approved !== undefined &&
    approved.appRoot === source.appRoot &&
    approved.filePath === source.filePath &&
    approved.content === source.content
    ? approved
    : undefined;
};
