import { isAbsolute, relative, sep } from "node:path";
import type { HostApprovalItem } from "../errors/landofile.ts";
import { formatValidationIssuePath } from "../schema/validation-issue-path.ts";
import { escapeDiagnosticText } from "./validation-issue-text.ts";

/** Where the project asks for it, from the project's root when the file is inside. */
const location = ({ file, path }: HostApprovalItem, appRoot?: string): string => {
  const inside = appRoot === undefined ? "" : relative(appRoot, file);
  const shown =
    inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside) ? file : inside;
  return escapeDiagnosticText(
    path.length === 0 ? shown : `${shown}, ${formatValidationIssuePath([...path])}`,
  );
};

/** One item for people to read: what it does, the project's exact text, then where the project says so. */
export const hostApprovalItemLines = (item: HostApprovalItem, appRoot: string): readonly string[] => [
  ...(item.detail === undefined
    ? []
    : item.detail.split("\n").map((line) => `  ${escapeDiagnosticText(line)}`)),
  `    from ${location(item, appRoot)}`,
];

/**
 * Mask an item and say so in its `detail`, since what is hidden can change what the item does. Every
 * surface that masks goes through here.
 */
export const maskHostApprovalItem = <Item extends HostApprovalItem>(
  item: Item,
  mask: (text: string) => string,
): Item => {
  const masked = {
    ...item,
    file: mask(item.file),
    path: item.path.map((segment) => (typeof segment === "string" ? mask(segment) : segment)),
    ...(item.outside === undefined
      ? {}
      : {
          outside: item.outside.map(({ path, leadsTo }) => ({
            path: mask(path),
            leadsTo: "target" in leadsTo ? { ...leadsTo, target: mask(leadsTo.target) } : leadsTo,
          })),
        }),
  };
  const detail = item.detail === undefined ? undefined : mask(item.detail);
  return detail === undefined || detail === item.detail
    ? masked
    : {
        ...masked,
        detail: `${detail}\n  Part of this is hidden here. Read all of it in\n    ${location(masked)}`,
      };
};
