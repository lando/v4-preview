/**
 * Uninstall's view of the host changes setup recorded. Each plugin's host maintainer receives the
 * receipts its plugin recorded and plans the undo it can prove, declaring the exact commands as a
 * `HostChange`; the engine gates that change's consent, runs only its declared steps through the
 * uninstall's one session, and moves the receipt through `begin-undo`, `forget`, or
 * `undo-failed`. A `standard` undo runs with `--purge`; a `separate` one (lingering, subordinate
 * ID ranges, the cgroups drop-in, CA trust) runs only when `--undo <id>` (or `--undo all`) names
 * it, because another Lando install or the user's own tools may rely on that host setting now.
 * `--undo` needs `--purge`: `--keep-data` leaves every recorded change in place. Every recorded
 * change is listed under the id `--undo` takes; one no maintainer plans (its owner has none, or
 * the change is a shared package Lando never removes) is a manual step with what the receipt says.
 * Receipts that cannot be read (a corrupt file, a newer format, no permission) never stop an
 * uninstall: it runs without any recorded undo, says so in a manual step naming the file and the
 * error, and `--purge` still removes the file with the data root. Explicit independently declared
 * undo ids still work. `all` needs readable receipts because it promises to select every undo.
 */
import {
  UninstallUndoNeedsPurgeError,
  UninstallUndoUnavailableError,
  UninstallUndoUnknownError,
} from "@lando/sdk/errors";
import type { HostChangeReceipt, HostChangeStep, HostUninstallStep } from "@lando/sdk/schema";
import { Effect } from "effect";

import type { UninstallMode, UninstallPlanStep } from "./uninstall.ts";

/** `--undo all` selects every supported undo, recorded or independently planned. */
const UNDO_ALL = "all";

/** The receipts file and why it could not be read, already redacted. */
export interface UnreadableReceipts {
  readonly file: string;
  readonly reason: string;
}

export const RECEIPTS_STEP_ID = "host-change-receipts";

/** The plan's step for receipts it could not read: nothing recorded is listed or undone. */
export const unreadableReceiptsStep = ({ file, reason }: UnreadableReceipts): UninstallPlanStep => ({
  id: RECEIPTS_STEP_ID,
  label: "recorded host changes",
  target: file,
  destructive: false,
  status: "manual",
  detail: `Lando could not read ${file}, its record of the host changes setup made (${reason}), so this uninstall lists and undoes none of them. Undo any you no longer want with your system's own tools; \`--purge\` still removes the file with the data root.`,
});

const undoable = (receipt: HostChangeReceipt) => receipt.undo._tag === "steps";

/**
 * Refuse `--undo` without `--purge`, or an id without an undoable receipt or static declaration.
 */
export const validateUndoSelection = (
  receipts: ReadonlyArray<HostChangeReceipt>,
  undo: ReadonlyArray<string>,
  mode: UninstallMode,
  contributed: {
    readonly independentIds?: ReadonlyArray<string>;
    readonly unreadable?: UnreadableReceipts;
  } = {},
): Effect.Effect<
  void,
  UninstallUndoNeedsPurgeError | UninstallUndoUnavailableError | UninstallUndoUnknownError
> => {
  if (undo.length > 0 && mode !== "purge") {
    return Effect.fail(
      new UninstallUndoNeedsPurgeError({
        message:
          "`--undo` undoes host changes only together with `--purge`; `--keep-data` leaves them in place.",
        remediation: `Rerun with \`--purge ${undo.map((id) => `--undo ${id}`).join(" ")}\` to undo them, or without \`--undo\` to keep them.`,
        undo,
      }),
    );
  }
  const { independentIds = [], unreadable } = contributed;
  if (unreadable !== undefined && undo.some((id) => id === UNDO_ALL || !independentIds.includes(id))) {
    const flags = independentIds.map((id) => `\`--undo ${id}\``).join(" or ");
    const alternative = flags === "" ? "" : `, or with only ${flags}, which doesn't need that record`;
    return Effect.fail(
      new UninstallUndoUnavailableError({
        message: `Lando could not read ${unreadable.file}, its record of the host changes setup made (${unreadable.reason}), so it can undo none of them.`,
        remediation: `Rerun without \`--undo\`${alternative}. \`--purge\` removes the unreadable record with the data root. Undo the other host changes you no longer want with your system's own tools.`,
        file: unreadable.file,
      }),
    );
  }
  const known = [...new Set([...receipts.filter(undoable).map(({ id }) => String(id)), ...independentIds])];
  const unknown = undo.filter((id) => id !== UNDO_ALL && !known.includes(id));
  if (unknown.length === 0) return Effect.void;
  return Effect.fail(
    new UninstallUndoUnknownError({
      message: `Lando found no undo for ${unknown.map((id) => `\`${id}\``).join(", ")}.`,
      remediation:
        known.length === 0
          ? "Run `lando uninstall` without `--undo`; no undo is available."
          : `Name one of ${known.map((id) => `\`${id}\``).join(", ")}, or \`--undo all\`.`,
      unknown,
      known,
    }),
  );
};

const shellQuote = (value: string): string =>
  /^[\w@%+=:,./-]+$/u.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

const commandText = (step: HostChangeStep): string =>
  `${step.privileged ? "sudo " : ""}${step.argv.map(shellQuote).join(" ")}`;

const commandsText = (steps: ReadonlyArray<HostChangeStep>): string =>
  steps.map((step) => `\`${commandText(step)}\``).join(", then ");

/**
 * A maintainer's owned step that needs separate consent becomes manual unless `--undo` names it,
 * even if the maintainer could not declare any commands.
 */
export const gateContributedUndo = (
  step: HostUninstallStep,
  undo: ReadonlyArray<string>,
  independentId?: string,
): HostUninstallStep => {
  const { change } = step;
  const id = step.receiptId ?? independentId ?? change?.id;
  if (independentId === undefined && (change === undefined || change.consent === "standard")) return step;
  if (id === undefined || step.status !== "owned") return step;
  if (change?.consent !== "interactive-only" && (undo.includes(UNDO_ALL) || undo.includes(id))) {
    return independentId === undefined
      ? { ...step, detail: `${step.detail} \`--undo\` named \`${id}\`.` }
      : step;
  }
  const manual = independentId === undefined ? undefined : change?.manual;
  const instructions =
    change === undefined
      ? "to attempt this undo."
      : manual === undefined
        ? `to let Lando undo it, or run ${commandsText(change.steps)}.`
        : `to attempt this undo. To undo it yourself: ${manual}`;
  return {
    ...step,
    status: "manual",
    detail: `${step.detail} Rerun with \`--purge --undo ${id}\` ${instructions} Another Lando install or your own tools may still rely on it.`,
  };
};

/** What `--keep-data` says about a step it leaves in place. */
export const keepDataDetail = (id: string | undefined): string =>
  id === undefined
    ? "Preserved by --keep-data; rerun with --purge to remove this host-maintained resource."
    : `Preserved by --keep-data; rerun with \`--purge --undo ${id}\` to undo it.`;

/** Whether running `step` needs the uninstall's administrator session. */
export const stepNeedsPrivilege = (step: Pick<HostUninstallStep, "change">): boolean =>
  step.change?.steps.some(({ privileged }) => privileged) === true;

/**
 * Manual steps, under the receipt's own id, for recorded changes no maintainer listed: the owner
 * has no maintainer, or the change is one Lando never undoes (a shared package).
 */
export const planUnlistedReceiptSteps = (
  receipts: ReadonlyArray<HostChangeReceipt>,
  input: { readonly mode: UninstallMode | undefined; readonly listed: ReadonlySet<string> },
): ReadonlyArray<UninstallPlanStep> =>
  receipts
    .filter(({ id, undo }) => !input.listed.has(String(id)) && undo._tag !== "none")
    .map((receipt): UninstallPlanStep => {
      const id = String(receipt.id);
      const base = { id, label: receipt.summary, target: id, destructive: false };
      const { undo } = receipt;
      if (input.mode !== "purge") {
        return {
          ...base,
          status: "skipped",
          detail: `Preserved by --keep-data; rerun with --purge to review undoing \`${id}\`.`,
        };
      }
      return {
        ...base,
        status: "manual",
        detail:
          undo._tag === "steps"
            ? `Setup recorded \`${id}\`, which no installed plugin can check, so undo it yourself if nothing needs it: run ${commandsText(undo.steps)}.`
            : `Setup recorded \`${id}\`; Lando does not undo it. ${undo.detail}`,
      };
    });
