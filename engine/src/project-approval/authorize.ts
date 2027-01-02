import { realpath, stat } from "node:fs/promises";
import type { PendingApproval } from "@lando/landofile/approval-text";
import { mapFailures } from "@lando/sdk/command-result";
import { HostApprovalRequiredError, type StateStoreError } from "@lando/sdk/errors";
import { hostApprovalItemLines, hostApprovalLimits, quoteProjectText } from "@lando/sdk/renderer";
import { InteractionService, Renderer, StateStore, type StateStoreShape } from "@lando/sdk/services";
import { Array as Arr, Context, Effect, Layer, Option } from "effect";
import { rememberDeclined } from "./declined.ts";
import { itemsForDecision, reportApprovals } from "./masking.ts";
import {
  CurrentScratchApproval,
  recipeScratchName,
  scratchCovers,
  scratchRefusal,
  scratchSubject,
} from "./scratch-approval.ts";
import { type PendingApprovals, PendingProjectApprovals, makeHostApprovalStore } from "./store.ts";
import { withoutProjectAccess } from "./workspace-access.ts";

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

/**
 * Save all that `work` approves in one change, once it is done. It takes the place of what the project
 * `replaces` had when `work` began, so an approval that another command saves meanwhile stays.
 */
export const withProjectApprovalTransaction = Effect.fnUntraced(function* <A, E, R>(
  work: Effect.Effect<A, E, R>,
  replaces: string,
) {
  const pending: PendingApprovals = {
    entries: [],
    checks: [],
    replaces,
  };
  const store = yield* makeHostApprovalStore(yield* StateStore);
  const replaced = yield* store.replaceable(replaces);
  const result = yield* work.pipe(Effect.provideService(PendingProjectApprovals, pending));
  yield* store.commit(
    pending.entries,
    Effect.forEach(pending.checks, (check) => check, { discard: true }),
    replaced,
  );
  return result;
});

export const verifyPinnedRoot = (
  pin: RootPin | undefined,
  canonicalRoot: string,
  items: () => HostApprovalRequiredError["items"],
) =>
  pin === undefined
    ? Effect.void
    : Effect.tryPromise({
        try: async () => {
          const anchored = await verifyNativeProjectRootPin(pin);
          if (anchored.root !== canonicalRoot) throw new Error("Project identity changed");
        },
        catch: () => projectRootChanged(canonicalRoot, items()),
      });

/**
 * Save the approvals routing held, exactly as they were reviewed. Each covers a digest that is checked
 * again at use, so a file that changed since needs a new approval instead of getting one here.
 */
export const saveHeldProjectApprovals = Effect.fnUntraced(function* ({ entries }: PendingApprovals) {
  const pin = yield* ProjectApprovalRootPin;
  const store = yield* makeHostApprovalStore(yield* StateStore);
  yield* store.commit(
    entries,
    Effect.forEach(
      new Set(entries.map(({ canonicalRoot }) => canonicalRoot)),
      (root) => verifyPinnedRoot(pin, root, () => [{ kind: "project-root", file: root, path: [] }]),
      { discard: true },
    ),
  );
});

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

export const declinedApprovalMessage = "You didn't approve this, so Lando didn't do it.";
export const declinedApprovalRemediation = "Run the command again if you change your mind.";

const missingGrants = new WeakSet<HostApprovalRequiredError>();
export const isMissingGrant = (error: HostApprovalRequiredError): boolean => missingGrants.has(error);

type Items = Arr.NonEmptyReadonlyArray<PendingApproval>;
type Grants = Arr.NonEmptyReadonlyArray<ApprovalGrant>;

/**
 * One thing a project does on this computer. `scope` names it, and the `digests` are all an approval of it
 * covers. Each one counts for itself later, so giving up a part asks nothing.
 */
export interface ApprovalGrant {
  readonly scope: string;
  readonly digests: Arr.NonEmptyReadonlyArray<string>;
  readonly items: Items;
  readonly verifyUnchanged?: Effect.Effect<void, HostApprovalRequiredError>;
  /** What the text of `items` shows too, though each has an approval of its own. */
  readonly covers?: readonly ApprovalGrant[];
}

export interface ApprovalRequest {
  readonly canonicalRoot: string;
  readonly grants: readonly ApprovalGrant[];
  readonly verify?: Effect.Effect<void, HostApprovalRequiredError>;
  /** The directory as it was first read, when that is not the invocation's own project. */
  readonly rootPin?: RootPin | undefined;
}

/** The items are written out only by a decision that shows them to somebody: see `itemsForDecision`. */
export type DecideProjectApproval = (request: {
  readonly appRoot: string;
  /** What to call the project, when its folder says nothing to a person. */
  readonly name?: string | undefined;
  readonly items: Items;
}) => Effect.Effect<boolean>;

/** Shared by everything one invocation asks. */
interface ApprovalPrompt {
  /** A "no" ends the asking, and what is left is refused. */
  allowed: boolean;
  /** What the question with the "no" was about. */
  declined?: ReadonlySet<string>;
  /**
   * A dry run may not ask, and its errors name only `lando app:trust`. While `routing` looks for the command,
   * `--trust-project` still counts, for a task with a `--dry-run` of its own. In a `preview` nobody can approve.
   */
  readonly dryRun?: "routing" | "preview";
  /**
   * The scripts that routing found under `--trust-project`, with the digest of each. The flag approves no
   * other script or content, so one that is added or changes before it runs is refused.
   */
  trustedScripts?: ReadonlyMap<string, string>;
  /**
   * Set when `--trust-project` was passed to a command that finds its projects itself. The command adds
   * each one before it asks about it, and the flag answers for no other.
   */
  trustedRoots?: Set<string>;
}
export const ProjectApprovalPrompt = Context.Reference<ApprovalPrompt | undefined>(
  "@lando/engine/ProjectApprovalPrompt",
  { defaultValue: () => undefined },
);

/** No terminal or a cancelled prompt leaves the current content unapproved. */
export const confirmProjectHostApproval: DecideProjectApproval = ({ appRoot, name, items }) =>
  Effect.gen(function* () {
    const renderer = yield* Effect.serviceOption(Renderer);
    const interaction = yield* Effect.serviceOption(InteractionService);
    if (Option.isNone(interaction) || (Option.isSome(renderer) && renderer.value.id === "json")) return false;
    const prompt = yield* ProjectApprovalPrompt;
    if (prompt?.allowed === false || !(yield* interaction.value.isInteractive)) return false;
    const shown = yield* itemsForDecision(items);
    const limits = hostApprovalLimits(shown);
    const message = [
      `${name ?? quoteProjectText(appRoot)} wants to use your computer:`,
      ...shown.map((item) => hostApprovalItemLines(item, appRoot).join("\n")),
      ...(limits === undefined ? [] : [limits]),
      shown.length === 1 ? "Allow this?" : `Allow all ${shown.length}?`,
    ].join("\n\n");
    const answer = yield* interaction.value
      .confirm({ message, default: false, reviewed: true })
      .pipe(Effect.orElseSucceed(() => false));
    if (!answer && prompt !== undefined) prompt.allowed = false;
    return answer;
  }).pipe(Effect.scoped);

/** Set while a project's own event step runs. All it reaches was asked about before the first step. */
export const ApprovalsSettled = Context.Reference<boolean>("@lando/engine/ApprovalsSettled", {
  defaultValue: () => false,
});

const grantKey = ({ scope, digests }: ApprovalGrant) => `${scope} ${digests.join(" ")}`;
const reachedBy = (grant: ApprovalGrant): Grants => [grant, ...(grant.covers ?? []).flatMap(reachedBy)];
const orAll = (some: readonly ApprovalGrant[], all: Grants): Grants =>
  Arr.isReadonlyArrayNonEmpty(some) ? some : all;

/**
 * Require an approval of the exact content behind every grant before its caller goes on. One question
 * covers all that is missing, and a yes records each of them. A `"check"` only looks approvals up.
 */
export const requireProjectApprovals = Effect.fnUntraced(function* (
  stateStore: StateStoreShape,
  { canonicalRoot, grants, verify: verifyRequest = Effect.void, rootPin }: ApprovalRequest,
  how: DecideProjectApproval | "check" | undefined,
) {
  const decide = (yield* ApprovalsSettled) ? "check" : how;
  if (!Arr.isReadonlyArrayNonEmpty(grants)) return;
  const wanted = Arr.dedupeWith(
    Arr.flatMap(grants, reachedBy),
    (left, right) => grantKey(left) === grantKey(right),
  );
  const report = yield* reportApprovals;
  const stored = mapFailures(
    (error: StateStoreError | HostApprovalRequiredError): HostApprovalRequiredError =>
      error._tag === "HostApprovalRequiredError"
        ? error
        : new HostApprovalRequiredError({
            appRoot: canonicalRoot,
            items: [{ kind: "approval-store", file: wanted[0].items[0].file, path: [] }],
            message: "Lando could not read or write your saved approvals.",
            remediation: error.remediation,
          }),
  );
  const store = yield* makeHostApprovalStore(stateStore).pipe(stored);
  const unapprovedGrants = store.missing(canonicalRoot, wanted).pipe(
    Effect.flatMap((some) => withoutProjectAccess(stateStore, canonicalRoot, some)),
    stored,
  );
  const missing = yield* unapprovedGrants;
  const changed =
    missing.length === 0 ? new Set() : yield* store.changed(canonicalRoot, missing).pipe(stored);
  const itemsOf = (some: Grants) =>
    Arr.flatMap(some, (grant) =>
      reachedBy(grant).some((reached) => changed.has(reached))
        ? Arr.map(grant.items, (item): PendingApproval => ({ ...item, changed: true }))
        : grant.items,
    );
  const items = () => report(itemsOf(orAll(missing, wanted)));
  const pin = rootPin ?? (yield* ProjectApprovalRootPin);
  const verify = Effect.forEach(
    [
      verifyPinnedRoot(pin, canonicalRoot, items),
      verifyRequest,
      ...wanted.map(({ verifyUnchanged = Effect.void }) => verifyUnchanged),
    ],
    (check) => check,
    { discard: true },
  );
  yield* verify;
  if (missing.length === 0) return;
  const current = yield* CurrentScratchApproval;
  const scratch = current !== undefined && scratchCovers(current, canonicalRoot) ? current : undefined;
  const askedAs = (grant: ApprovalGrant) => `${canonicalRoot} ${grantKey(grant)}`;
  const unapproved = new Set(missing);
  const subject = {
    appRoot: canonicalRoot,
    items: itemsOf(
      orAll(
        grants.filter((grant) => reachedBy(grant).some((reached) => unapproved.has(reached))),
        wanted,
      ),
    ),
  };
  const prompt = yield* ProjectApprovalPrompt;
  const mayPrompt = prompt?.allowed;
  const trusted = prompt?.trustedScripts;
  const replaced =
    trusted !== undefined &&
    missing.some(
      ({ scope, digests, items: [{ kind }] }) =>
        kind === "script" && !digests.includes(trusted.get(scope) ?? ""),
    );
  const approved =
    decide !== "check" &&
    prompt?.dryRun !== "preview" &&
    !replaced &&
    (scratch?.trusted === true ||
      (decide !== undefined && prompt?.trustedRoots?.has(canonicalRoot) === true) ||
      (yield* decide?.(
        scratch === undefined
          ? subject
          : { ...scratchSubject(scratch, subject), name: recipeScratchName(scratch) },
      ) ?? Effect.succeed(false)));
  if (!approved) {
    if (prompt !== undefined && mayPrompt === true && !prompt.allowed)
      prompt.declined = new Set(missing.map(askedAs));
    const refused = { appRoot: canonicalRoot, items: items() };
    if (missing.every((grant) => prompt?.declined?.has(askedAs(grant)))) {
      const refusal = new HostApprovalRequiredError({
        ...(scratch === undefined ? refused : scratchSubject(scratch, refused)),
        message: declinedApprovalMessage,
        remediation: declinedApprovalRemediation,
      });
      rememberDeclined(refusal.items);
      missingGrants.add(refusal);
      return yield* refusal;
    }
    if (scratch !== undefined) return yield* scratchRefusal(scratch, refused, prompt?.dryRun === "preview");
    const refusal = new HostApprovalRequiredError({
      ...refused,
      message:
        decide === "check" || replaced
          ? "The listed items are not approved, or they changed after Lando asked about them."
          : "This project needs your approval to use your computer.",
      remediation:
        prompt?.dryRun === undefined
          ? "Review the listed items, then run `lando app:trust`, or pass `--trust-project` to a command that asks for approval, such as `lando start`."
          : "Review the listed items, then run `lando app:trust`.",
    });
    missingGrants.add(refusal);
    return yield* refusal;
  }
  // Checked again while the store is locked: the question and the lock can both take any time.
  yield* store.approve(canonicalRoot, missing, verify, wanted).pipe(stored);
  const removed = yield* unapprovedGrants;
  if (Arr.isReadonlyArrayNonEmpty(removed))
    return yield* new HostApprovalRequiredError({
      appRoot: canonicalRoot,
      items: report(itemsOf(removed)),
      message: "The approval of the listed items was removed while Lando was asking about others.",
      remediation: "Run the command again, so that Lando asks about them too.",
    });
});

type RequireApprovals = (
  request: ApprovalRequest,
  mode: "ask" | "check",
) => Effect.Effect<void, HostApprovalRequiredError>;

/** How this runtime approves what a project does. Without it, nothing can be approved. */
export const ProjectApprovals = Context.Reference<RequireApprovals | undefined>(
  "@lando/engine/ProjectApprovals",
  { defaultValue: () => undefined },
);

/** `explicitRoot` is the project that `--trust-project` approves. */
export const makeProjectApprovals = (
  explicitRoot?: string,
  decide: DecideProjectApproval = confirmProjectHostApproval,
) =>
  Effect.map(
    StateStore,
    (store): RequireApprovals =>
      (request, mode) =>
        requireProjectApprovals(
          store,
          request,
          mode === "check"
            ? mode
            : explicitRoot === request.canonicalRoot
              ? () => Effect.succeed(true)
              : decide,
        ),
  );

export const projectApprovalLayer = (...how: Parameters<typeof makeProjectApprovals>) =>
  Layer.effect(ProjectApprovals, makeProjectApprovals(...how));

/**
 * Operations ask once at their start, for everything they can reach. Everywhere else is a `"check"`,
 * which refuses what is not approved, even with `--trust-project`.
 */
export const requireApprovals: RequireApprovals = Effect.fnUntraced(function* (request, mode) {
  const { canonicalRoot, grants } = request;
  if (!Arr.isReadonlyArrayNonEmpty(grants)) return;
  const require = yield* ProjectApprovals;
  if (require !== undefined) return yield* require(request, mode);
  const report = yield* reportApprovals;
  return yield* missingProjectApproval(
    canonicalRoot,
    report(Arr.flatMap(Arr.flatMap(grants, reachedBy), ({ items }) => items)),
  );
});
