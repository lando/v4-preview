import { realpath, stat } from "node:fs/promises";
import { mapFailures } from "@lando/sdk/command-result";
import { HostApprovalRequiredError } from "@lando/sdk/errors";
import { hostApprovalItemLines, hostApprovalLimits, quoteProjectText } from "@lando/sdk/renderer";
import { InteractionService, Renderer, StateStore } from "@lando/sdk/services";
import { Context, Effect, Option } from "effect";
import { type ReportApprovals, itemsForDecision, reportApprovals } from "./masking.ts";
import { ScratchForkApproval, forkCovers, forkRefusal, forkSubject } from "./scratch-fork.ts";
import { PendingProjectApprovals, makeHostApprovalStore } from "./store.ts";

export type PendingApprovals = NonNullable<typeof PendingProjectApprovals.Service>;
type ApprovalStore = Effect.Success<ReturnType<typeof makeHostApprovalStore>>;

export type ObserveProjectApprovalWrite = (approval: {
  readonly canonicalRoot: string;
  readonly scope: string;
}) => void;
export const ProjectApprovalWrites = Context.Reference<ObserveProjectApprovalWrite | undefined>(
  "@lando/engine/ProjectApprovalWrites",
  { defaultValue: () => undefined },
);

const readProjectIdentity = async (directory: string) => {
  const root = await realpath(directory);
  const identity = await stat(root, { bigint: true });
  if (!identity.isDirectory()) throw new Error("Project root is not a directory");
  return { root, device: identity.dev, inode: identity.ino };
};

const nativeRootPinBrand = Symbol("native project root pin");
export type RootPin = { readonly [nativeRootPinBrand]: true };
const nativeRootPins = new WeakMap<
  RootPin,
  {
    readonly directory: string;
    readonly selected: Awaited<ReturnType<typeof readProjectIdentity>>;
  }
>();

export const pinProjectApprovalRoot = async (directory: string): Promise<RootPin> => {
  const selected = await readProjectIdentity(directory);
  const pin = Object.freeze({ [nativeRootPinBrand]: true as const });
  nativeRootPins.set(pin, { directory, selected });
  return pin;
};

export const verifyNativeProjectRootPin = async (pin: RootPin, requestedRoot?: string) => {
  const record = nativeRootPins.get(pin);
  if (record === undefined) throw new Error("Unrecognized project root pin");
  const { selected, directory } = record;
  const current = await readProjectIdentity(directory);
  if (
    current.root !== selected.root ||
    current.device !== selected.device ||
    current.inode !== selected.inode ||
    (requestedRoot !== undefined && (await realpath(requestedRoot)) !== selected.root)
  )
    throw new Error("Project identity changed");
  return { root: selected.root, device: selected.device.toString(), inode: selected.inode.toString() };
};

export const ProjectApprovalRootPin = Context.Reference<RootPin | undefined>(
  "@lando/engine/ProjectApprovalRootPin",
  { defaultValue: () => undefined },
);

const verifyProjectApprovalRoot = (canonicalRoot: string, items: () => HostApprovalRequiredError["items"]) =>
  Effect.flatMap(ProjectApprovalRootPin, (pin) =>
    pin === undefined
      ? Effect.void
      : Effect.tryPromise({
          try: async () => {
            const anchored = await verifyNativeProjectRootPin(pin);
            if (anchored.root !== canonicalRoot) throw new Error("Project identity changed");
          },
          catch: () => projectRootChanged(canonicalRoot, items()),
        }),
  );

const saveApprovals = Effect.fnUntraced(function* (
  entries: PendingApprovals["entries"],
  verify: Effect.Effect<void, HostApprovalRequiredError>,
) {
  if (entries.length === 0) return;
  const store = yield* makeHostApprovalStore(yield* StateStore);
  const written = yield* store.commit(entries, verify);
  const report = yield* ProjectApprovalWrites;
  for (const approval of written) report?.(approval);
});

/** Hold invocation-local receipts through discovery, then commit all verified grants in one mutation. */
export const withProjectApprovalTransaction = Effect.fnUntraced(function* <A, E, R>(
  work: Effect.Effect<A, E, R>,
) {
  if ((yield* PendingProjectApprovals) !== undefined) return yield* work;
  const pending: PendingApprovals = { entries: [], checks: [] };
  const result = yield* work.pipe(Effect.provideService(PendingProjectApprovals, pending));
  yield* saveApprovals(
    pending.entries,
    Effect.forEach(pending.checks, (check) => check, { discard: true }),
  );
  return result;
});

/**
 * Save the approvals routing held, exactly as they were reviewed. Each covers a digest that is checked
 * again at use, so a file that changed since needs a new approval instead of getting one here.
 */
export const saveHeldProjectApprovals = (held: PendingApprovals) =>
  saveApprovals(
    held.entries,
    Effect.forEach(
      new Set(held.entries.map(({ canonicalRoot }) => canonicalRoot)),
      (root) => verifyProjectApprovalRoot(root, () => [{ kind: "project-root", file: root, path: [] }]),
      { discard: true },
    ),
  );

export const missingProjectApproval = (appRoot: string, items: HostApprovalRequiredError["items"]) =>
  new HostApprovalRequiredError({
    appRoot,
    items,
    message: "Lando cannot verify project approval for the listed host access.",
    remediation: "Use a runtime with project host approval configured and review the current project.",
  });

/** A directory that approvals belong to is no longer the one Lando selected, so none of them count. */
export const projectRootChanged = (
  appRoot: string,
  items: HostApprovalRequiredError["items"],
  directory: "project directory" | "scratch app's directory" = "project directory",
) =>
  new HostApprovalRequiredError({
    appRoot,
    items,
    message: `The ${directory} was moved, replaced, or became unreadable while Lando was checking it.`,
    remediation: `Check that nothing else is changing the ${directory}, then run the command again.`,
  });

interface ProjectApprovalRequest<E> {
  readonly canonicalRoot: string;
  readonly scope: string;
  readonly digest: string;
  readonly items: Parameters<ReportApprovals>[0];
  readonly verifyUnchanged: Effect.Effect<void, E>;
}

/** The items are written out only by a decision that shows them to somebody: see `itemsForDecision`. */
export type DecideProjectApproval = (
  request: Pick<ProjectApprovalRequest<never>, "items"> & { readonly appRoot: string },
) => Effect.Effect<boolean>;

/** One interactive approval attempt per native invocation, shared across bootstrap phases. */
export const ReserveProjectApprovalPrompt = Context.Reference<(() => boolean) | undefined>(
  "@lando/engine/ReserveProjectApprovalPrompt",
  { defaultValue: () => undefined },
);

/** Marks a preview: whoever decides, it asks nothing and approves nothing. */
export const refusePreviewApproval = (): boolean => false;

/** Marks routing with `--dry-run`: it never asks, and the command may turn out to take no `--trust-project`. */
export const refuseRoutedPrompt = (): boolean => false;

/** The commands that approve a project from this invocation, for an error's remediation. */
export const approvalCommands = Effect.map(ReserveProjectApprovalPrompt, (reserve) =>
  reserve === refusePreviewApproval || reserve === refuseRoutedPrompt
    ? "run `lando app:trust`"
    : "run `lando app:trust` or explicitly pass `--trust-project`",
);

/** No terminal or a cancelled prompt leaves the current content unapproved. */
export const confirmProjectHostApproval: DecideProjectApproval = ({ appRoot, items }) =>
  Effect.gen(function* () {
    const renderer = yield* Effect.serviceOption(Renderer);
    const interaction = yield* Effect.serviceOption(InteractionService);
    if (Option.isNone(interaction) || (Option.isSome(renderer) && renderer.value.id === "json")) return false;
    if (!(yield* interaction.value.isInteractive)) return false;
    const reserve = yield* ReserveProjectApprovalPrompt;
    if (reserve?.() === false) return false;
    const shown = yield* itemsForDecision(items);
    const limits = hostApprovalLimits(shown);
    const message = [
      `${quoteProjectText(appRoot)} wants to use your computer:`,
      ...shown.map((item) => hostApprovalItemLines(item, appRoot).join("\n")),
      ...(limits === undefined ? [] : [limits]),
      shown.length === 1 ? "Allow this?" : `Allow all ${shown.length}?`,
    ].join("\n\n");
    return yield* interaction.value
      .confirm({ message, default: false, reviewed: true })
      .pipe(Effect.orElseSucceed(() => false));
  }).pipe(Effect.scoped);

/** Require consent for the exact covered snapshot before handing it to the next stage. */
export const requireProjectApproval = Effect.fnUntraced(function* <E>(
  store: ApprovalStore,
  request: ProjectApprovalRequest<E>,
  decide?: DecideProjectApproval,
) {
  const { canonicalRoot, scope, digest, items, verifyUnchanged } = request;
  const report = yield* reportApprovals;
  const written = () => report(items);
  const verify = verifyProjectApprovalRoot(canonicalRoot, written).pipe(Effect.andThen(verifyUnchanged));
  const record = { canonicalRoot, scope, digest };
  if (yield* store.has(record)) {
    yield* verify;
    return;
  }
  yield* verify;
  const previewing = (yield* ReserveProjectApprovalPrompt) === refusePreviewApproval;
  const scratchFork = yield* ScratchForkApproval;
  const fork = scratchFork !== undefined && forkCovers(scratchFork, canonicalRoot) ? scratchFork : undefined;
  const subject = { appRoot: canonicalRoot, items };
  if (
    previewing ||
    (fork?.trusted !== true &&
      (decide === undefined || !(yield* decide(fork === undefined ? subject : forkSubject(fork, subject)))))
  ) {
    if (fork !== undefined) return yield* forkRefusal(fork, { appRoot: canonicalRoot, items: written() });
    return yield* new HostApprovalRequiredError({
      appRoot: canonicalRoot,
      items: written(),
      message: "This project needs your approval to use your computer.",
      remediation: `Review the listed items, then ${yield* approvalCommands}.`,
    });
  }
  yield* verify;
  if (yield* store.approve(record, verify)) (yield* ProjectApprovalWrites)?.(record);
  yield* verify;
  const pending = yield* PendingProjectApprovals;
  pending?.checks.push(
    verify.pipe(
      mapFailures((error) =>
        error instanceof HostApprovalRequiredError ? error : missingProjectApproval(canonicalRoot, written()),
      ),
    ),
  );
});
