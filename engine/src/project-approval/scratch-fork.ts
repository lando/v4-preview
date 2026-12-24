import { join, relative } from "node:path";
import { isPathWithin } from "@lando/paths";
import { HostApprovalRequiredError } from "@lando/sdk/errors";
import { Context } from "effect";
import type { RootPin } from "./authorize.ts";

interface PinnedRoot {
  readonly root: string;
  readonly pin: RootPin;
}

/**
 * The approvals of one scratch fork. The approval store reads and writes them for every request about
 * the fork, so a fork uses what its source app is approved for and saves nothing itself.
 */
export interface ForkApproval {
  readonly source: PinnedRoot;
  /** The directory Lando manages for the fork, once it exists. */
  managed?: PinnedRoot;
  /** A full fork runs from a copy in the managed directory. Other forks run from the source. */
  readonly full: boolean;
  /** The caller approved the whole fork with `--trust-project`. */
  readonly trusted: boolean;
  readonly answered: Set<string>;
}

/** Set while a scratch fork is acquired, for every approval request made on its behalf. */
export const ScratchForkApproval = Context.Reference<ForkApproval | undefined>(
  "@lando/engine/ScratchForkApproval",
  { defaultValue: () => undefined },
);

/** `--trust-project` on a command that starts a scratch fork. */
export const TrustScratchFork = Context.Reference<boolean>("@lando/engine/TrustScratchFork", {
  defaultValue: () => false,
});

/** Whether a request is about the fork. Its start can also ask about another project, such as the global app. */
export const forkCovers = ({ source, managed }: ForkApproval, canonicalRoot: string): boolean =>
  canonicalRoot === source.root || canonicalRoot === managed?.root;

/** The file of the source app that `file` was copied from. */
export const forkSourceFile = ({ source, managed }: ForkApproval, file: string): string =>
  managed !== undefined && isPathWithin(managed.root, file)
    ? join(source.root, relative(managed.root, file))
    : file;

/** Name the source app, which is the one a user can review and approve. */
export const forkRefusal = (
  fork: ForkApproval,
  { appRoot, items: [first, ...rest] }: Pick<HostApprovalRequiredError, "appRoot" | "items">,
) => {
  const { root } = fork.source;
  const inSource = (item: typeof first) => ({ ...item, file: forkSourceFile(fork, item.file) });
  return new HostApprovalRequiredError({
    appRoot: root,
    items: [inSource(first), ...rest.map(inSource)],
    message: `The fork of ${root} needs approval before its configuration can use the host.`,
    remediation:
      appRoot === root
        ? `Review the listed items, then run \`lando app:trust\` in ${root}, or pass \`--trust-project\` to approve only this fork. Approving the app doesn't cover an item that differs in the fork.`
        : "Review the listed items, then pass `--trust-project` to approve only this fork. An approval of the app doesn't cover them in a copy.",
  });
};
