import type { WorkspaceFetchDetails } from "@lando/engine/workspaces/local";
import { isPlainRefName } from "@lando/git/ref";
import { shellArg } from "@lando/paths/shell-quote";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import type { WorkspaceFetch } from "@lando/sdk/schema";
import { type UiDocument, uiCode, uiDocument, uiKv, uiText } from "@lando/sdk/ui";

export type WorkspaceFetchView = {
  readonly result: WorkspaceFetch;
  readonly details?: WorkspaceFetchDetails;
  /** Whether the command ran in the project's own checkout, where a printed Git command needs no folder. */
  readonly inProject?: boolean;
};

const maxKeptLines = 10;

export const count = (value: number, singular: string, plural = `${singular}s`) =>
  `${value} ${value === 1 ? singular : plural}`;

/** Offers each name once: Git refuses a name in use, and a branch below or above one, whatever its case. */
export const nameOffers = (taken: readonly string[]) => {
  const used = taken.map((name) => name.toLowerCase());
  return (name: string): boolean => {
    const wanted = name.toLowerCase();
    if (
      !isPlainRefName(name) ||
      used.some((held) => held === wanted || held.startsWith(`${wanted}/`) || wanted.startsWith(`${held}/`))
    )
      return false;
    used.push(wanted);
    return true;
  };
};

type Kept = WorkspaceFetch["kept"][number];

const describeName = (name: string) => {
  const [, kind, short = ""] = /^refs\/(heads|tags)\/(.+)$/su.exec(name) ?? [];
  return {
    kind,
    short,
    label: kind === undefined ? name : `${kind === "heads" ? "branch" : "tag"} ${short}`,
  };
};

type Printing = {
  /** How a command reaches the project's repository from here. */
  readonly git: string;
  readonly offer: ((name: string) => boolean) | undefined;
};

const keptRow = ({ name, ref }: Kept, { git, offer }: Printing) => {
  const { kind, short, label } = describeName(name);
  if (name === "refs/stash" || name.startsWith("stash@{"))
    return { label, command: `${git} stash apply ${ref}` };
  if (kind === undefined || offer?.(short) !== true) return { label };
  return { label, command: `${git} ${kind === "heads" ? "switch -c" : "tag"} ${short} ${ref}` };
};

export const keptLines = (kept: readonly Kept[], ref: string, printing: Printing) => {
  const rows = kept.slice(0, maxKeptLines).map((tip) => {
    const { label, command } = keptRow(tip, printing);
    return { label: escapeDiagnosticText(label), command, ref: tip.ref };
  });
  const width = Math.max(0, ...rows.flatMap(({ label, command }) => (command ? [label.length] : [])));
  const hidden = kept.length - rows.length;
  return [
    ...rows.map(({ label, command, ref }) =>
      command === undefined ? `${label}  ${ref}` : `${label.padEnd(width)}  ${command}`,
    ),
    ...(hidden === 0 ? [] : [`and ${hidden} more: ${printing.git} for-each-ref ${shellArg(`${ref}*`)}`]),
  ];
};

const failedRows = (failed: WorkspaceFetch["failed"]) =>
  failed.map(({ name, reason }) => ({
    label: escapeDiagnosticText(describeName(name).label),
    value: escapeDiagnosticText(reason),
  }));

export const continueCommands = (
  { ref }: Pick<WorkspaceFetch, "ref">,
  { name, branch }: Pick<WorkspaceFetchDetails, "name" | "branch">,
  { git, offer }: Printing,
) => {
  switch (branch) {
    case "current":
      return undefined;
    case "behind":
      return isPlainRefName(name)
        ? {
            heading: `Continue on your branch ${name}. Merge only after the switch worked:`,
            commands: [`${git} switch ${name}`, `${git} merge ${ref}`],
          }
        : undefined;
    case "absent":
      return offer?.(name) === true
        ? { heading: "Continue here:", commands: [`${git} switch -c ${name} ${ref}`] }
        : undefined;
  }
};

const uncommittedLine = (
  result: WorkspaceFetch,
  { uncommitted, directory }: WorkspaceFetchDetails,
): string | undefined => {
  if (uncommitted === undefined)
    return result.commits === 0 && result.kept.length === 0 && result.failed.length === 0
      ? `Only commits are fetched. To bring other changes, commit them in ${directory} first.`
      : undefined;
  const { changed, untracked, operation } = uncommitted;
  const parts = [
    ...(changed === 0 ? [] : [count(changed, "changed file")]),
    ...(untracked === 0 ? [] : [count(untracked, "untracked file")]),
    ...(operation === undefined ? [] : [`an unfinished ${operation}`]),
  ];
  return parts.length === 0
    ? undefined
    : `Not fetched, because they are not commits: ${parts.join(", ")}. They stay in ${directory}.`;
};

const present = ({ result, details, inProject }: WorkspaceFetchView) => {
  const { commits, kept, failed, left, ref, previousCommit, projectRoot } = result;
  const name = details?.name ?? result.workspaceId;
  const head = result.headCommit.slice(0, 7);
  const moved = previousCommit !== result.headCommit;
  const nothingNew = !moved && kept.length === 0;
  const was = moved && previousCommit !== undefined ? `, was ${previousCommit.slice(0, 7)}` : "";
  const noCommits = kept.length === 0 ? "no new commits" : "no new commits on its current branch";
  const printing = {
    git: inProject === true || projectRoot === undefined ? "git" : `git -C ${shellArg(projectRoot)}`,
    offer: details && nameOffers(details.takenNames),
  };
  return {
    title: `Fetched workspace ${name}: ${
      nothingNew
        ? `nothing new. ${ref} is at ${head}.`
        : `${commits === 0 ? noCommits : count(commits, "new commit")}.`
    }`,
    rows: nothingNew
      ? []
      : [
          { label: "Ref", value: `${ref}  (${head}${was})` },
          { label: "From", value: result.baseCommit.slice(0, 7) },
        ],
    continueWith:
      nothingNew || details === undefined ? undefined : continueCommands(result, details, printing),
    kept: keptLines(kept, ref, printing),
    failed: failedRows(failed),
    notes: [
      ...(left === 0
        ? []
        : [
            `Not yet fetched: ${left} more ${left === 1 ? "branch, tag or stash" : "branches, tags or stashes"}. Run lando workspace:fetch ${name} again.`,
          ]),
      ...(details === undefined ? [] : [uncommittedLine(result, details)]),
    ].filter((line) => line !== undefined),
  };
};

export const keptHeading = "Also kept, because no branch or tag of this project has them:";
const failedHeading = "Not fetched:";

export const buildWorkspaceFetchDocument = (view: WorkspaceFetchView, note?: string): UiDocument => {
  const { title, rows, continueWith, kept, failed, notes } = present(view);
  return uiDocument({
    title,
    blocks: [
      ...(note === undefined ? [] : [uiText(note, { dim: true })]),
      ...(rows.length === 0 ? [] : [uiKv(rows)]),
      ...(continueWith === undefined
        ? []
        : [uiText(continueWith.heading), uiCode(continueWith.commands.join("\n"))]),
      ...(kept.length === 0 ? [] : [uiText(keptHeading), uiCode(kept.join("\n"))]),
      ...(failed.length === 0 ? [] : [uiText(failedHeading), uiKv(failed)]),
      ...notes.map((line) => uiText(line)),
    ],
  });
};

export const renderPlainWorkspaceFetchResult = (view: WorkspaceFetchView, note?: string): string => {
  const { title, rows, continueWith, kept, failed, notes } = present(view);
  const failedWidth = Math.max(0, ...failed.map(({ label }) => label.length));
  return [
    ...(note === undefined ? [] : [note]),
    title,
    ...rows.map(({ label, value }) => `  ${label.padEnd(4)}  ${value}`),
    ...(continueWith === undefined
      ? []
      : [continueWith.heading, ...continueWith.commands.map((command) => `  ${command}`)]),
    ...(kept.length === 0 ? [] : [keptHeading, ...kept.map((line) => `  ${line}`)]),
    ...(failed.length === 0
      ? []
      : [failedHeading, ...failed.map(({ label, value }) => `  ${label.padEnd(failedWidth)}  ${value}`)]),
    ...notes,
  ].join("\n");
};
