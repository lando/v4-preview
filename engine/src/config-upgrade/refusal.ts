import { provenanceOf } from "@lando/landofile/provenance";
import { ConfigUpgradeBlockedError, LandofileWriteValidationError } from "@lando/sdk/errors";
import {
  type LoadScopedLandofile,
  type ValidationIssuePath,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import type { AppConfigTarget } from "../config-write/app-config-file.ts";
import type { BatchRefusalCause } from "../config-write/batch-edit.ts";
import { documentSizeRemediation } from "../config-write/write-advice.ts";
import { type NeededEdit, shownChanges } from "./evaluate.ts";

/** One step per edit, for a user who makes the change themselves. */
export const byHand = (edits: readonly NeededEdit[]): string =>
  shownChanges(edits)
    .map(({ op, path, value }) =>
      op === "set" ? `Set \`${path}\` to ${JSON.stringify(value)}.` : `Remove \`${path}\`.`,
    )
    .join("\n");

/** Lando cannot write `edits` in `file`. `cause` is why, as the shared config writer found it. */
export const unwritable = (
  file: string,
  edits: readonly NeededEdit[],
  cause: BatchRefusalCause,
): LandofileWriteValidationError => {
  const steps = `The file was left unchanged.\nEdit ${file} by hand:\n${byHand(edits)}`;
  if (cause instanceof LandofileWriteValidationError)
    return new LandofileWriteValidationError({
      message: cause.message,
      file: cause.file,
      ...(cause.path === undefined ? {} : { path: cause.path }),
      issues: cause.issues,
      remediation: steps,
    });
  const message =
    "message" in cause
      ? cause.message
      : `Lando cannot make this change in ${file} without affecting other parts of its YAML, such as a shared anchor.`;
  return new LandofileWriteValidationError({
    file,
    message,
    issues: [{ ...("reason" in cause ? { reason: cause.reason } : {}), path: cause.path, message }],
    remediation:
      "reason" in cause && cause.reason === "document-too-large"
        ? `${documentSizeRemediation} The file was left unchanged.`
        : steps,
  });
};

/** Where the Landofile gets what it has at `path`: the value, or the parent that hides it. */
const decidingOrigin = (landofile: LoadScopedLandofile, path: ValidationIssuePath) => {
  let node = provenanceOf(landofile)?.origins;
  let depth = 0;
  for (const key of path) {
    const child = node?.children.get(key);
    if (child === undefined) break;
    node = child;
    depth++;
  }
  if (node === undefined) return undefined;
  const { file, path: decided = path.slice(0, depth) } = node.source;
  return { file, decided, authored: [...decided, ...path.slice(depth)] };
};

const upgradeCommand = (id: string, { local }: AppConfigTarget) =>
  `lando app:config:upgrade ${id}${local ? " --local" : ""}`;

/** Whether `edit` removes a value that `target` does not hold, so no change there can settle it. */
export const heldElsewhere = (
  { file, typescriptFile }: AppConfigTarget,
  landofile: LoadScopedLandofile,
  { op, path }: NeededEdit,
) => {
  const holder = op === "unset" ? decidingOrigin(landofile, path)?.file : undefined;
  return holder !== undefined && holder !== file && holder !== typescriptFile;
};

/** Changing `target` leaves the Landofile with `remaining` to settle. */
export const blocked = (
  id: string,
  target: AppConfigTarget,
  landofile: LoadScopedLandofile,
  remaining: readonly [NeededEdit, ...NeededEdit[]],
) => {
  const { file } = target;
  const [{ op, path: first }] = remaining;
  const origin = decidingOrigin(landofile, first);
  const source = origin?.file;
  const path = formatValidationIssuePath(first);
  const decided = origin === undefined ? path : formatValidationIssuePath(origin.decided);
  const owner = source ?? "another part of the Landofile";
  const place = decided === path ? owner : `\`${decided}\` in ${owner}`;
  // Lando checks its copy of a remote include against the lockfile, so an edit there would only break the app.
  const copied = provenanceOf(landofile)?.documents.some(
    (document) => document.file === source && document.include?.location === "remote",
  );
  const where = copied
    ? `Change the include where it is published (${source} is Lando's copy), then run \`lando app:includes:update\`:`
    : `Edit ${source} by hand:`;
  const there = remaining.flatMap((edit) => {
    const at = decidingOrigin(landofile, edit.path);
    return at?.file === source ? [{ ...edit, path: at?.authored ?? edit.path }] : [];
  });
  return new ConfigUpgradeBlockedError({
    id,
    path,
    file,
    ...(source === undefined ? {} : { source }),
    message:
      op === "unset"
        ? `\`${path}\` comes from ${place}, so ${source === file ? "changing the service itself" : `editing ${file}`} would not remove it. Nothing was written.`
        : `${place} overrides \`${path}\`, so setting it ${source === file ? "on the service itself" : `in ${file}`} would have no effect. Nothing was written.`,
    remediation: [
      ...(source === undefined ? [] : [where]),
      byHand(there),
      `Then run \`${upgradeCommand(id, target)}\` again.`,
    ].join("\n"),
  });
};

/** The same refusal, when the upgrade can be made in `other` instead. */
export const blockedHere = ({ message, id, path, file }: ConfigUpgradeBlockedError, other: AppConfigTarget) =>
  new ConfigUpgradeBlockedError({
    message,
    id,
    path,
    file,
    source: other.file,
    remediation: `Run \`${upgradeCommand(id, other)}\` to write ${other.file} instead.`,
  });
