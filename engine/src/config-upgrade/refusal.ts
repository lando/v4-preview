import { provenanceOf } from "@lando/landofile/provenance";
import { ConfigUpgradeBlockedError, LandofileWriteValidationError } from "@lando/sdk/errors";
import {
  type LoadScopedLandofile,
  type ValidationIssuePath,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import { type AppConfigTarget, appConfigTarget } from "../config-write/app-config-file.ts";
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
  const steps = `Edit ${file} by hand:\n${byHand(edits)}`;
  if (cause instanceof LandofileWriteValidationError)
    return new LandofileWriteValidationError({
      message: cause.message,
      file: cause.file,
      ...(cause.path === undefined ? {} : { path: cause.path }),
      issues: cause.issues,
      remediation: `${cause.remediation}\n${steps}`,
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
        : `The file was left unchanged.\n${steps}`,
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

/** Every edit was made in the candidate, but the Landofile still has `remaining` to settle. */
export const blocked = (
  id: string,
  target: AppConfigTarget,
  landofile: LoadScopedLandofile,
  attempted: { readonly remaining: readonly [NeededEdit, ...NeededEdit[]]; readonly removes: boolean },
) => {
  const { file, root, local } = target;
  const remaining = attempted.remaining.map((edit) => ({
    edit,
    origin: decidingOrigin(landofile, edit.path),
  }));
  const [{ op, path: first }] = attempted.remaining;
  const origin = decidingOrigin(landofile, first);
  const source = origin?.file;
  const path = formatValidationIssuePath(first);
  const decided = origin === undefined ? path : formatValidationIssuePath(origin.decided);
  const owner = source ?? "another part of the Landofile";
  const place = decided === path ? owner : `\`${decided}\` in ${owner}`;
  const command = `lando app:config:upgrade ${id}`;
  // Switching files helps only if the other file decides everything left and this one holds nothing to remove.
  const other = appConfigTarget(root, local ? "canonical" : "local");
  const switchFile =
    !attempted.removes &&
    remaining.every(
      ({ edit, origin }) =>
        origin?.file === other.file &&
        formatValidationIssuePath(origin.authored) === formatValidationIssuePath(edit.path),
    );
  // Lando checks its copy of a remote include against the lockfile, so an edit there would only break the app.
  const copied = provenanceOf(landofile)?.documents.some(
    (document) => document.file === source && document.include?.location === "remote",
  );
  const where = copied
    ? `Change the include where it is published (${source} is Lando's copy), then run \`lando app:includes:update\`:`
    : `Edit ${source} by hand:`;
  const there = remaining.flatMap(({ edit, origin }) =>
    origin?.file === source ? [{ ...edit, path: origin?.authored ?? edit.path }] : [],
  );
  return new ConfigUpgradeBlockedError({
    id,
    path,
    file,
    ...(source === undefined ? {} : { source }),
    message:
      op === "unset"
        ? `\`${path}\` comes from ${place}, so ${source === file ? "changing the service itself" : `editing ${file}`} would not remove it. Nothing was written.`
        : `${place} overrides \`${path}\`, so setting it ${source === file ? "on the service itself" : `in ${file}`} would have no effect. Nothing was written.`,
    remediation: switchFile
      ? `Run \`${command}${local ? "" : " --local"}\` to write ${other.file} instead.`
      : [
          ...(source === undefined ? [] : [where]),
          byHand(there),
          `Then run \`${command}${local ? " --local" : ""}\` again.`,
        ].join("\n"),
  });
};
