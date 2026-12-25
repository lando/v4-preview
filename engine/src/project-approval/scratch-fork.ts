import { join, relative } from "node:path";
import { isPathWithin } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import { HostApprovalRequiredError } from "@lando/sdk/errors";
import { Context, type Effect } from "effect";
import type { RootPin } from "./authorize.ts";

interface PinnedRoot {
  /** The directory as the caller named it, which `root` resolves. */
  readonly directory: string;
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

/** The path in the source app that `file` was copied from. */
const forkSourceFile = ({ source, managed }: ForkApproval, file: string): string => {
  const copy = [managed?.root, managed?.directory].find(
    (directory) => directory !== undefined && isPathWithin(directory, file),
  );
  return copy === undefined ? file : join(source.root, relative(copy, file));
};

interface ApprovalSubject<Item> {
  readonly appRoot: string;
  readonly items: readonly [Item, ...Item[]];
}

/** Name the source app, which is the one a user knows and can review. */
export const forkSubject = <Item extends { readonly file: string }>(
  fork: ForkApproval,
  { appRoot, items: [first, ...rest] }: ApprovalSubject<Item>,
): ApprovalSubject<Item> => {
  const inSource = (item: Item) => ({ ...item, file: forkSourceFile(fork, item.file) });
  return {
    appRoot: forkSourceFile(fork, appRoot),
    items: [inSource(first), ...rest.map(inSource)],
  };
};

/** Report a failed check of the fork at its source app. The cause and its remediation stay as raised. */
export const reportAtSource =
  (fork: ForkApproval | undefined) =>
  <A, E, R>(check: Effect.Effect<A, E | HostApprovalRequiredError, R>) =>
    check.pipe(
      mapFailures((error) =>
        fork !== undefined && error instanceof HostApprovalRequiredError
          ? new HostApprovalRequiredError({
              ...forkSubject(fork, error),
              message: error.message,
              remediation: error.remediation,
            })
          : error,
      ),
    );

/** Nobody approved `subject` for the fork. */
export const forkRefusal = (
  fork: ForkApproval,
  subject: Pick<HostApprovalRequiredError, "appRoot" | "items">,
) => {
  const { root } = fork.source;
  return new HostApprovalRequiredError({
    ...forkSubject(fork, subject),
    message: `The fork of ${root} needs your approval to use your computer.`,
    remediation:
      subject.appRoot === root
        ? `Review the listed items, then run \`lando app:trust\` in ${root}, or pass \`--trust-project\` to approve only this fork. Approving the app doesn't cover an item that differs in the fork.`
        : "Review the listed items, then pass `--trust-project` to approve only this fork. An approval of the app doesn't cover them in a copy.",
  });
};
