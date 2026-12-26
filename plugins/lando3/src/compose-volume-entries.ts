import { posix } from "node:path";
import { hasPlainObjectPrototype } from "./lowering-contract.ts";

const SHORT = /^([A-Za-z]:[\\/][^:]*|[^:]*):(.*)$/u;

/** What a Compose `volumes` entry mounts, or nothing for an anonymous volume. */
export const volumeSource = (entry: unknown): string | undefined => {
  if (typeof entry === "string") return SHORT.exec(entry)?.[1];
  if (!hasPlainObjectPrototype(entry) || entry.type !== "bind") return undefined;
  return typeof entry.source === "string" ? entry.source : undefined;
};

export const volumeTarget = (entry: unknown): string => {
  const target =
    typeof entry === "string"
      ? (SHORT.exec(entry)?.[2]?.split(":")[0] ?? entry)
      : hasPlainObjectPrototype(entry)
        ? entry.target
        : undefined;
  return typeof target === "string" ? posix.join(target, "/").replace(/(?<=.)\/$/u, "") : "";
};

const DIRECTORY = /^\$(?:(PWD|HOME)|\{(PWD|HOME)\})(?=$|\/)/u;

/** Compose filled in `$PWD` and `$HOME`. Lando 4 reads both as text and has a spelling for each. */
export const withoutShellDirectory = (entry: unknown): unknown => {
  const source = volumeSource(entry);
  if (source === undefined || !DIRECTORY.test(source)) return entry;
  const spelled = source.replace(DIRECTORY, (_match, bare?: string, braced?: string) =>
    (bare ?? braced) === "PWD" ? "." : "~",
  );
  return typeof entry === "string"
    ? `${spelled}${entry.slice(source.length)}`
    : { ...(hasPlainObjectPrototype(entry) ? entry : {}), source: spelled };
};
