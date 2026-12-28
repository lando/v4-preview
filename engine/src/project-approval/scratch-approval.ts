import { join, relative } from "node:path";
import { isPathWithin } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import { HostApprovalRequiredError } from "@lando/sdk/errors";
import { quoteProjectText } from "@lando/sdk/renderer";
import { Context, type Effect } from "effect";
import type { RootPin } from "./authorize.ts";
import { wasDeclined } from "./declined.ts";

export interface PinnedRoot {
  /** The directory as the caller named it, which `root` resolves. */
  readonly directory: string;
  readonly root: string;
  readonly pin: RootPin;
}

/**
 * The approvals of one scratch app. The approval store reads and writes them for every request about
 * that app, so none of them is saved.
 */
export type ScratchApproval = {
  /** The directory Lando manages for the scratch app, once it exists. */
  managed?: PinnedRoot;
  /** The caller approved the whole scratch app with `--trust-project`. */
  readonly trusted: boolean;
  readonly answered: Set<string>;
} & (
  | {
      /** The app that a fork is made from. What that app is approved for counts for the fork too. */
      readonly source: PinnedRoot;
      /** A full fork runs from a copy in the managed directory. Other forks run from the source. */
      readonly full: boolean;
    }
  | {
      readonly source?: undefined;
      readonly full?: undefined;
      /** The recipe as the caller named it. */
      readonly recipe: string;
    }
);

/** Set while a scratch app is acquired, for every approval request made on its behalf. */
export const CurrentScratchApproval = Context.Reference<ScratchApproval | undefined>(
  "@lando/engine/CurrentScratchApproval",
  { defaultValue: () => undefined },
);

/** `--trust-project` on a command that starts a scratch app. */
export const TrustScratch = Context.Reference<boolean>("@lando/engine/TrustScratch", {
  defaultValue: () => false,
});

/** Whether a request is about the scratch app. Its start can also ask about another project, such as the global app. */
export const scratchCovers = ({ source, managed }: ScratchApproval, canonicalRoot: string): boolean =>
  canonicalRoot === source?.root || canonicalRoot === managed?.root;

/** The path in the source app that `file` was copied from. */
export const scratchSourceFile = ({ source, managed }: ScratchApproval, file: string): string => {
  const copy = [managed?.root, managed?.directory].find(
    (directory) => directory !== undefined && isPathWithin(directory, file),
  );
  return source === undefined || copy === undefined ? file : join(source.root, relative(copy, file));
};

interface ApprovalSubject<Item> {
  readonly appRoot: string;
  readonly items: readonly [Item, ...Item[]];
}

/** Name the source app of a fork, which is the one a user knows and can review. */
export const scratchSubject = <Item extends { readonly file: string }>(
  scratch: ScratchApproval,
  { appRoot, items: [first, ...rest] }: ApprovalSubject<Item>,
): ApprovalSubject<Item> => {
  const inSource = (item: Item) => ({ ...item, file: scratchSourceFile(scratch, item.file) });
  return {
    appRoot: scratchSourceFile(scratch, appRoot),
    items: [inSource(first), ...rest.map(inSource)],
  };
};

/** Nobody knows the folder a recipe is rendered into, so a question about it names the recipe. */
export const recipeScratchName = (scratch: ScratchApproval): string | undefined =>
  scratch.source === undefined
    ? `The scratch app from recipe ${quoteProjectText(scratch.recipe)}`
    : undefined;

/**
 * Report a failed check of a fork at its source app. The cause and its remediation stay as raised. The
 * refusal after a no is there already, and a terminal recognizes its items by identity.
 */
export const reportAtSource =
  (scratch: ScratchApproval | undefined) =>
  <A, E, R>(check: Effect.Effect<A, E | HostApprovalRequiredError, R>) =>
    check.pipe(
      mapFailures((error) =>
        scratch !== undefined && error instanceof HostApprovalRequiredError && !wasDeclined(error.items)
          ? new HostApprovalRequiredError({
              ...scratchSubject(scratch, error),
              message: error.message,
              remediation: error.remediation,
            })
          : error,
      ),
    );

/** What a person can do about a refusal. A preview takes no approval, so there the flag would not help. */
const scratchRemediation = ({ source }: ScratchApproval, appRoot: string, preview: boolean) => {
  if (preview)
    return appRoot === source?.root
      ? `Review the listed items, then run \`lando app:trust\` in ${appRoot}, or start the fork again and approve them when Lando asks.`
      : "Start the scratch app again, and approve the listed items when Lando asks.";
  if (source === undefined)
    return "Review the listed items, then start the scratch app yourself with `--trust-project`. That approves only the one scratch app it starts.";
  return appRoot === source.root
    ? `Review the listed items, then run \`lando app:trust\` in ${source.root}, or start the fork with \`--trust-project\` to approve only that fork. Approving the app doesn't cover an item that differs in the fork.`
    : "Review the listed items, then start the fork with `--trust-project` to approve only that fork. An approval of the app doesn't cover them in a copy.";
};

/** Nobody approved `subject` for the scratch app. */
export const scratchRefusal = (
  scratch: ScratchApproval,
  subject: Pick<HostApprovalRequiredError, "appRoot" | "items">,
  preview: boolean,
) => {
  const name =
    scratch.source === undefined ? recipeScratchName(scratch) : `The fork of ${scratch.source.root}`;
  return new HostApprovalRequiredError({
    ...scratchSubject(scratch, subject),
    message: `${name} needs your approval to use your computer.`,
    remediation: scratchRemediation(scratch, subject.appRoot, preview),
  });
};
