import type { HostApprovalItem, HostApprovalRequest } from "@lando/sdk/errors";
import { expressionScopeRoots, parseLandofileValueEither } from "@lando/sdk/expressions";
import { projectTextLines, quoteProjectText } from "@lando/sdk/renderer";
import { REDACTED, type Redactor, createRedactor, isSecretFieldName } from "@lando/sdk/secrets";
import { Array as Arr, Result } from "effect";
import type { EnvironmentRead } from "./environment-dependencies.ts";

/**
 * The only ways to put a project's text in an item. Each one hides what the reader of the item must not
 * see before it formats the text, so an item knows exactly whether something in it is hidden.
 */
export interface ApprovalText {
  /** A value inside a sentence of Lando's, always on one line. */
  readonly quoted: (text: string) => string;
  /** `name=value` inside a sentence of Lando's. */
  readonly assigned: (name: string, value: string) => string;
  /** A block of the project's own lines, such as a command. */
  readonly lines: (text: string) => readonly string[];
  /** Set when items are read as one text. Returns true from the second time it gets a `key`. */
  readonly repeats?: ((key: string) => boolean) | undefined;
}

/** A headline, then lines whose indentation says whose words they are, as `projectTextLines` explains. */
export type ApprovalDetail = HostApprovalRequest["detail"];

/** An item whose text is built only when somebody gets to read it. */
export interface PendingApproval extends Omit<HostApprovalRequest, "detail"> {
  readonly describe: (text: ApprovalText) => ApprovalDetail;
}

type ReportedFailure = Extract<HostApprovalItem, { readonly detail?: never }>;

/** `line` settles a finished line, so that masking it again later changes nothing. */
export interface ApprovalMask {
  readonly text: (text: string) => string;
  readonly assigned: (name: string, value: string) => string;
  readonly line: (line: string) => string;
}

/** A reference names a secret or a variable and holds no value. */
const isReference = (value: string) => /^(?:\$\{[^}]*\}|\{\{(?:(?!\}\})[^"])*\}\})$/u.test(value);

/** Hides known secret values and everything that looks like one, for text that leaves the terminal. */
export const reportApprovalMask = ({ redactString }: Pick<Redactor, "redactString">): ApprovalMask => ({
  text: redactString,
  assigned: (name, value) => {
    if (isSecretFieldName(name) && value !== "" && !isReference(value)) return REDACTED;
    const masked = redactString(`${name}=${value}`);
    return masked.startsWith(`${name}=`) ? masked.slice(name.length + 1) : REDACTED;
  },
  line: redactString,
});

const HIDDEN = "  Part of this is hidden. Read it in the file below.";

/** Whether planning left a service's value for a run to fill in. Text that cannot be read counts, to be safe. */
const readsServices = (text: string): boolean => {
  if (!/\{\{.*services/su.test(text)) return false;
  const template = parseLandofileValueEither(text, { filePath: "" });
  return Result.isFailure(template) || expressionScopeRoots(template.success).has("services");
};
const LATER =
  "  Lando fills in what comes from `services` when this runs. Check what the project sets it to.";

/** Write an item out. Without a mask, only what looks like a secret is hidden. */
export const writeApproval = (
  { describe, ...item }: PendingApproval,
  mask: ApprovalMask = reportApprovalMask(createRedactor("secrets")),
  repeats?: ApprovalText["repeats"],
): HostApprovalRequest => {
  let hidden = false;
  let later = false;
  const hide = (text: string, shown: string) => {
    if (shown !== text) hidden = true;
    return shown;
  };
  const project = (value: string, shown: string) => {
    if (readsServices(value)) later = true;
    return hide(value, shown);
  };
  const text = (value: string) => project(value, mask.text(value));
  const [headline, ...body] = describe({
    quoted: (value) => quoteProjectText(text(value)),
    assigned: (name, value) =>
      `${quoteProjectText(text(name))}=${quoteProjectText(project(value, mask.assigned(name, value)))}`,
    lines: (value) => projectTextLines(text(value)),
    repeats,
  });
  const settled = (line: string) => hide(line, mask.line(line));
  const detail: ApprovalDetail = [settled(headline), ...body.map(settled), ...(later ? [LATER] : [])];
  return {
    ...item,
    file: mask.text(item.file),
    path: item.path.map((segment) => (typeof segment === "string" ? mask.text(segment) : segment)),
    ...(item.outside === undefined ? {} : { outside: Arr.map(item.outside, writeOutside(mask)) }),
    detail: hidden ? [...detail, HIDDEN] : detail,
  };
};

type Outside = NonNullable<HostApprovalRequest["outside"]>[number];
const writeOutside =
  ({ text }: ApprovalMask) =>
  ({ path, leadsTo }: Outside): Outside => ({
    path: text(path),
    leadsTo: "target" in leadsTo ? { ...leadsTo, target: text(leadsTo.target) } : leadsTo,
  });

/** One setting can need an approval as written and as planned. When both say the same, list it once. */
export const saysTheSame = (left: HostApprovalItem, right: HostApprovalItem) => Bun.deepEquals(left, right);

/** Write out the items of an error. A failed check has no text of its own. */
export const writeApprovals = (
  items: Arr.NonEmptyReadonlyArray<PendingApproval | ReportedFailure>,
  mask?: ApprovalMask,
  repeats?: ApprovalText["repeats"],
): Arr.NonEmptyReadonlyArray<HostApprovalItem> =>
  Arr.dedupeWith(
    Arr.map(items, (item) => ("describe" in item ? writeApproval(item, mask, repeats) : item)),
    saysTheSame,
  );

export const typeScriptApproval = (file: string): PendingApproval => ({
  kind: "typescript",
  file,
  path: [],
  describe: () => [
    "Run this TypeScript Landofile whenever Lando reads the app",
    "  A change to it, or to a file it imports, asks again.",
  ],
});

export const pluginApproval = ({
  name,
  file,
  replacesBundled,
}: {
  readonly name: string;
  readonly file: string;
  readonly replacesBundled: boolean;
}): PendingApproval => ({
  kind: "plugin",
  file,
  path: [],
  describe: (text) => [
    `Run the plugin ${text.quoted(name)} whenever Lando works with the app`,
    ...(replacesBundled ? [`  It replaces Lando's own ${text.quoted(name)}.`] : []),
    "  A change to any of its files asks again.",
  ],
});

export const environmentApproval = ({ name, source: { file, path } }: EnvironmentRead): PendingApproval => ({
  kind: "environment",
  file,
  path,
  describe: (text) => [
    name === "*"
      ? "Read any variable from your environment"
      : `Read ${text.quoted(name)} from your environment`,
  ],
});

export const secretReferenceApproval = (
  reference: string,
  { file, path }: Pick<HostApprovalRequest, "file" | "path">,
): PendingApproval => ({
  kind: "secret-reference",
  file,
  path,
  describe: (text) => [
    reference.includes("://")
      ? `Read ${text.quoted(reference)} from your secret store`
      : `Read the secret ${text.quoted(reference)}`,
  ],
});

export const gitCredentialsApproval = (
  { file, path }: Pick<HostApprovalRequest, "file" | "path">,
  { url, authentication }: { readonly url: string; readonly authentication: "ssh" | "https-challenge" },
): PendingApproval => ({
  kind: "git-credentials",
  file,
  path,
  describe: (text) => [
    `Use your ${authentication === "ssh" ? "SSH keys" : "saved Git credentials"} to download this repository`,
    ...text.lines(url),
  ],
});
