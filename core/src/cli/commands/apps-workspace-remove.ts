import type { RemovalPreview, RemovedWorkspaceDetails } from "@lando/engine/workspaces/local";
import { shellArg } from "@lando/paths/shell-quote";
import { mapFailures } from "@lando/sdk/command-result";
import { CommandConfirmationError } from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import type { WorkspaceRemoveResult } from "@lando/sdk/schema";
import { type UiDocument, uiCode, uiDocument, uiKv, uiText } from "@lando/sdk/ui";
import { Effect } from "effect";
import { canConfirmCommand, confirmCommand } from "../require-confirmation";
import { booleanFlag, specFlagsOf, stringFlag } from "../spec/input-coercion";
import { continueCommands, count, keptHeading, keptLines, nameOffers } from "./apps-workspace-fetch";

/** A question names at most this many ignored entries, and a "yes" covers only what it names. */
const maxAskedEntries = 20;

type Row = { readonly label: string; readonly value: string };

const alignedRows = (rows: readonly Row[]) => {
  const width = Math.max(0, ...rows.map(({ label }) => label.length));
  return rows.map(({ label, value }) => `  ${label.padEnd(width)}  ${value}`);
};

const missingFolder = ({ folder, folderState, lastCommit }: RemovalPreview): readonly string[] => [
  folderState === "absent"
    ? `Its folder ${folder} is gone, so Lando could not check it for uncommitted files or bring its commits home.`
    : `The folder at ${folder} is not the one Lando created, so it is left alone. Lando could not check the workspace's own folder for uncommitted files or bring its commits home.`,
  ...(lastCommit === undefined
    ? []
    : [
        `The last commit Lando knows of it is ${lastCommit.commit.slice(0, 7)}; this project ${lastCommit.inProject ? "has" : "does not have"} it.`,
      ]),
];

const removalQuestion = (preview: RemovalPreview): string => {
  const { name, volumes, volumesUnlisted, entries, repositories } = preview;
  const reflogCommits = preview.reflogCommits.length;
  const hasFolder = preview.folderState === "created";
  const shown = entries.slice(0, maxAskedEntries).map(escapeDiagnosticText).join(", ");
  const rows: readonly Row[] = [
    ...(hasFolder ? [{ label: "Folder", value: preview.folder }] : []),
    ...(volumesUnlisted
      ? [
          {
            label: "Volumes",
            value: "all it has; Lando cannot list them while the runtime is not running",
          },
        ]
      : volumes.length === 0
        ? []
        : [{ label: "Volumes", value: volumes.join(", ") }]),
    ...(entries.length === 0
      ? []
      : [
          {
            label: "Ignored",
            value:
              entries.length > maxAskedEntries
                ? `${shown} and ${entries.length - maxAskedEntries} more`
                : shown,
          },
        ]),
    ...repositories.slice(0, maxAskedEntries).map((repository) => ({
      label: "Git repository",
      value: `${escapeDiagnosticText(repository)}, with every commit only it has`,
    })),
    ...(repositories.length > maxAskedEntries
      ? [{ label: "Git repository", value: `and ${repositories.length - maxAskedEntries} more` }]
      : []),
  ];
  return [
    `Removing workspace ${name} deletes:`,
    ...(rows.length === 0 ? ["  Its containers and its record"] : alignedRows(rows)),
    ...(preview.running ? ["The workspace is running and is stopped first."] : []),
    ...(reflogCommits === 0
      ? []
      : [
          `${count(reflogCommits, "commit")} that only Git's reflog remembers (after a reset, an amend or a dropped stash) ${reflogCommits === 1 ? "is" : "are"} not kept.`,
        ]),
    ...(preview.leavesLfsContent
      ? ["Git LFS content made in this workspace is not copied. Push it first."]
      : []),
    ...(hasFolder ? [] : missingFolder(preview)),
    `${hasFolder ? "Its commits are brought into this project first. " : ""}No Landofile events run.`,
    `Remove workspace ${name}?`,
  ].join("\n");
};

/** The same as the question for a script. It names no folder of the host. */
const removalSteps = (preview: RemovalPreview, ignored: readonly string[]): readonly string[] => {
  const { name, volumes, volumesUnlisted } = preview;
  const hasFolder = preview.folderState === "created";
  return [
    ...(preview.running ? [`Stop workspace ${name}.`] : []),
    ...(hasFolder ? [`Bring the commits of workspace ${name} into this project.`] : []),
    ...(volumesUnlisted
      ? [`Delete every volume of workspace ${name}.`]
      : volumes.map((volume) => `Delete volume ${volume}.`)),
    ...(hasFolder ? [`Delete the folder of workspace ${name}.`] : []),
    ...ignored.map((entry) => `Delete ignored ${entry}.`),
  ];
};

/** Asks for everything a removal deletes, and answers with the ignored entries that may go. */
export const confirmWorkspaceRemoval = Effect.fnUntraced(function* (input: unknown, preview: RemovalPreview) {
  const flags = specFlagsOf(input);
  const includeIgnored = booleanFlag(flags, "include-ignored");
  const requestId = stringFlag(flags, "request");
  const ignored = [...new Set([...preview.entries, ...preview.repositories])];
  // An entry that nobody agreed to is refused by name, with the flag that covers it.
  if (booleanFlag(flags, "yes")) return includeIgnored ? ignored : [];
  if (!includeIgnored && ignored.length > maxAskedEntries && (yield* canConfirmCommand(input))) return [];
  yield* confirmCommand(input, {
    commandId: "apps:workspace:remove",
    message: removalQuestion(preview),
    steps: removalSteps(preview, ignored),
  }).pipe(
    mapFailures(
      (error) =>
        new CommandConfirmationError({
          ...error,
          message: error.message,
          remediation: [
            "lando workspace:remove",
            requestId === undefined ? preview.name : `--request ${requestId}`,
            "--yes",
            ...(ignored.length === 0 ? [] : ["--include-ignored"]),
          ].join(" "),
        }),
    ),
  );
  return ignored;
});

export type WorkspaceRemoveView = {
  readonly result: WorkspaceRemoveResult;
  readonly details?: RemovedWorkspaceDetails;
  readonly projectRoot?: string;
  /** Whether the command ran in the project's own checkout, where a printed Git command needs no folder. */
  readonly inProject?: boolean;
};

const removedTitle = (
  name: string,
  { ref, kept, removed }: WorkspaceRemoveResult,
  { folderState, volumesUnlisted }: Partial<RemovedWorkspaceDetails>,
) => {
  if (folderState === "created" && ref === undefined && kept.length === 0)
    return `Removed workspace ${name}. This project already had its commits.`;
  if (folderState === "absent" && removed.length === 0)
    return `Removed the record of workspace ${name}. It had no folder${volumesUnlisted ? "" : " and no app data"}.`;
  return `Removed workspace ${name}.`;
};

const keptSnapshots = (
  { snapshots }: WorkspaceRemoveResult,
  { folder, folderState }: RemovedWorkspaceDetails,
): readonly string[] => {
  if (snapshots === undefined) return [];
  const { snapshots: taken, checkpoints } = snapshots;
  const kept =
    taken === "unknown" || checkpoints === "unknown"
      ? "Lando could not count the snapshots of this workspace. Any it has are kept."
      : `Kept ${[
          ...(taken === 0 ? [] : [count(taken, "snapshot")]),
          ...(checkpoints === 0 ? [] : [count(checkpoints, "checkpoint")]),
        ].join(" and ")} of this workspace.`;
  // The command takes only a folder that is gone.
  return [
    folder === undefined || folderState === "foreign"
      ? kept
      : `${kept} Delete them: lando destroy --root ${shellArg(folder)} --purge`,
  ];
};

const present = ({ result, details, projectRoot, inProject }: WorkspaceRemoveView) => {
  const { ref, kept } = result;
  const name = details?.name ?? result.workspaceId;
  const { takenNames, branch, refCommit } = details ?? {};
  const printing = {
    git: inProject === true || projectRoot === undefined ? "git" : `git -C ${shellArg(projectRoot)}`,
    offer: takenNames && nameOffers(takenNames),
  };
  return {
    title: removedTitle(name, result, details ?? {}),
    rows:
      ref === undefined
        ? []
        : [{ label: "Kept", value: refCommit === undefined ? ref : `${ref}  (${refCommit.slice(0, 7)})` }],
    continueWith:
      ref === undefined || branch === undefined
        ? undefined
        : continueCommands({ ref }, { name, branch }, printing),
    kept:
      kept.length === 0 ? [] : keptLines(kept, ref ?? kept[0]?.ref.replace(/\.[^.]*$/u, "") ?? "", printing),
    notes: details === undefined ? [] : keptSnapshots(result, details),
  };
};

export const buildWorkspaceRemoveDocument = (view: WorkspaceRemoveView, note?: string): UiDocument => {
  const { title, rows, continueWith, kept, notes } = present(view);
  return uiDocument({
    title,
    blocks: [
      ...(note === undefined ? [] : [uiText(note, { dim: true })]),
      ...(rows.length === 0 ? [] : [uiKv(rows)]),
      ...(continueWith === undefined
        ? []
        : [uiText(continueWith.heading), uiCode(continueWith.commands.join("\n"))]),
      ...(kept.length === 0 ? [] : [uiText(keptHeading), uiCode(kept.join("\n"))]),
      ...notes.map((line) => uiText(line)),
    ],
  });
};

export const renderPlainWorkspaceRemoveResult = (view: WorkspaceRemoveView, note?: string): string => {
  const { title, rows, continueWith, kept, notes } = present(view);
  return [
    ...(note === undefined ? [] : [note]),
    title,
    ...alignedRows(rows),
    ...(continueWith === undefined
      ? []
      : [continueWith.heading, ...continueWith.commands.map((command) => `  ${command}`)]),
    ...(kept.length === 0 ? [] : [keptHeading, ...kept.map((line) => `  ${line}`)]),
    ...notes,
  ].join("\n");
};
