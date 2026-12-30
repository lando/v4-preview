import { isAbsolute, relative, sep } from "node:path";
import type { HostApprovalItem } from "../errors/landofile.ts";
import { formatValidationIssuePath } from "../schema/validation-issue-path.ts";
import { projectTextLine, quoteProjectText } from "./project-text.ts";
import { escapeDiagnosticText } from "./validation-issue-text.ts";

/** Where the project asks for it, from the project's root when the file is inside. */
const location = ({ file, path }: HostApprovalItem, appRoot: string): string => {
  const inside = relative(appRoot, file);
  const shown = quoteProjectText(
    inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside) ? file : inside,
  );
  return path.length === 0 ? shown : `${shown}, ${projectTextLine(formatValidationIssuePath([...path]))}`;
};

/** One item for people to read: what it does, the project's exact text, then where the project says so. */
export const hostApprovalItemLines = (item: HostApprovalItem, appRoot: string): readonly string[] => [
  ...(item.detail ?? []).map((line) => (line === "" ? "" : `  ${escapeDiagnosticText(line)}`)),
  ...(item.changed ? ["    This changed since you approved it."] : []),
  `    from ${location(item, appRoot)}`,
];

const RUNS_A_COMMAND: ReadonlySet<HostApprovalItem["kind"]> = new Set([
  "event-command",
  "tooling-command",
  "tooling-var",
  "readiness-command",
]);

/** What an approval of these items leaves out, or undefined when none of them runs a command. */
export const hostApprovalLimits = (items: readonly Pick<HostApprovalItem, "kind">[]): string | undefined =>
  items.some(({ kind }) => RUNS_A_COMMAND.has(kind))
    ? "Lando asks again if a command here changes, but not if a file it runs changes."
    : undefined;
