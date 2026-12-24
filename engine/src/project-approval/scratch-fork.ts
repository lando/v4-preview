import { join, relative } from "node:path";
import { isPathWithin } from "@lando/paths";
import { HostApprovalRequiredError } from "@lando/sdk/errors";
import { Context, Effect } from "effect";
import { type RootPin, verifyNativeProjectRootPin } from "./authorize.ts";
import type { HostApprovalStore } from "./store.ts";

/** A scratch fork uses what its source app is approved for. Nothing approved for the fork is saved. */
export interface ForkApproval {
  readonly source: { readonly root: string; readonly pin: RootPin };
  /** The managed copy of a full fork. Other forks run from the source directory. */
  readonly copy?: { readonly root: string; readonly pin: RootPin };
  /** What this invocation approved for the fork alone. */
  readonly answered: Set<string>;
}

export const ScratchForkApproval = Context.Reference<ForkApproval | undefined>(
  "@lando/engine/ScratchForkApproval",
  { defaultValue: () => undefined },
);

export const verifyForkRoots = async ({ source, copy }: ForkApproval): Promise<void> => {
  await verifyNativeProjectRootPin(source.pin, source.root);
  if (copy !== undefined) await verifyNativeProjectRootPin(copy.pin, copy.root);
};

/** Reads the approvals of the source app. An answer for the fork stays in memory, for its later checks. */
export const forkApprovalStore = (
  store: HostApprovalStore,
  { answered }: ForkApproval,
): Pick<HostApprovalStore, "has" | "approve"> => {
  const key = ({ canonicalRoot, scope, digest }: Parameters<HostApprovalStore["has"]>[0]) =>
    JSON.stringify([canonicalRoot, scope, digest]);
  return {
    has: (record) => (answered.has(key(record)) ? Effect.succeed(true) : store.has(record)),
    approve: (record, verify = Effect.void) =>
      Effect.as(
        Effect.tap(verify, () => Effect.sync(() => answered.add(key(record)))),
        false,
      ),
  };
};

/** The file of the source app that `file` was copied from. */
export const forkSourceFile = ({ source, copy }: ForkApproval, file: string): string =>
  copy !== undefined && isPathWithin(copy.root, file) ? join(source.root, relative(copy.root, file)) : file;

/** Name the source app, which is the one a user can review and approve. */
export const forkRefusal = (fork: ForkApproval, { items }: HostApprovalRequiredError) => {
  const [first, ...rest] = items;
  const inSource = (item: typeof first) => ({ ...item, file: forkSourceFile(fork, item.file) });
  return new HostApprovalRequiredError({
    appRoot: fork.source.root,
    items: [inSource(first), ...rest.map(inSource)],
    message: `The fork of ${fork.source.root} needs approval before its configuration can use the host.`,
    remediation: `Review the listed items, then run \`lando app:trust\` in ${fork.source.root}, or pass \`--trust-project\` to approve only this fork. Approving the app doesn't cover an item that differs in the fork.`,
  });
};
