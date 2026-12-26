import { posix, win32 } from "node:path";
import { isLegacyTagged } from "@lando/sdk/landofile";
import type { ConfigTranslateDiagnostic } from "@lando/sdk/schema";
import type { ClaimCursor } from "./claims.ts";
import type { Lando3Path } from "./contract.ts";
import { hasPlainObjectPrototype } from "./lowering-contract.ts";
import { rewrittenServiceKey, unsupportedRemoteContext } from "./service-diagnostics.ts";

const CONTEXT = ["image", "context"];
const LOCAL_COPY_REMEDIATION =
  "Place the source inside the app root and add an explicit COPY to your Lando 4 Dockerfile.";
const hasUnsafePathSyntax = (path: string): boolean =>
  /[\\$*?[\]]/u.test(path) || Array.from(path).some((character) => character < " " || character === "\u007f");
const OWNER = /^[\w.-]+(?::[\w.-]+)?$/u;
const MODE = /^[0-7]{1,4}$/u;
const isScalar = (value: unknown): value is string | number =>
  typeof value === "string" || typeof value === "number";

const isRemote = (source: string): boolean =>
  !win32.isAbsolute(source) && (/^[a-z][a-z0-9+.-]*:/iu.test(source) || source.startsWith("git@"));

const contextEntry = (value: unknown): Readonly<Record<string, unknown>> => {
  if (hasPlainObjectPrototype(value) && !isLegacyTagged(value)) return value;
  if (typeof value !== "string") return {};
  // A URL or drive prefix is part of a source, not the short form separator.
  if (value.includes("://") || value.startsWith("git@") || win32.isAbsolute(value)) return { source: value };
  const [source, target, extra] = value.split(":");
  return extra === undefined ? { source, target } : {};
};

const IGNORED_FIELDS = [
  "type",
  "content",
  "contents",
  "include",
  "exclude",
  "includes",
  "excludes",
  "read_only",
  "readOnly",
  "scope",
] as const;

export const lowerApi4ImageContext = (
  cursor: ClaimCursor,
  base: "image" | "inline" | "path" | undefined,
): {
  readonly copies: readonly string[];
  readonly renamed: boolean;
  readonly diagnostics: readonly ConfigTranslateDiagnostic[];
} => {
  const context = cursor.take(CONTEXT);
  const copies: string[] = [];
  const diagnostics: ConfigTranslateDiagnostic[] = [];
  let renamed = false;
  if (!context) return { copies, renamed, diagnostics };
  const items: readonly unknown[] = Array.isArray(context) ? context : [context];
  for (const [index, value] of items.entries()) {
    const path: Lando3Path = Array.isArray(context) ? [...CONTEXT, index] : CONTEXT;
    const reject = (message: string, remediation = LOCAL_COPY_REMEDIATION) =>
      diagnostics.push(cursor.rejectTree(path, message, remediation));
    const entry = contextEntry(value);
    const source = entry.source || entry.src;
    if (typeof source === "string" && isRemote(source)) {
      cursor.mapTo(path);
      diagnostics.push(unsupportedRemoteContext({ ctx: cursor.ctx, relative: path }));
      continue;
    }
    if (typeof source !== "string" || source === "" || hasUnsafePathSyntax(source)) {
      reject("This image context entry needs a literal local source path.");
      continue;
    }
    const relative = posix.normalize(source).replace(/\/$/, "");
    if (win32.isAbsolute(source) || relative === ".." || relative.startsWith("../")) {
      reject("This image context source is outside the app-relative build context.");
      continue;
    }
    if (entry.instructions) {
      diagnostics.push(
        cursor.rejectTree(
          [...path, "instructions"],
          "Custom image context instructions refer to Lando 3's staged file paths and cannot be translated safely.",
          "Move these instructions to your Dockerfile and use project-relative paths for context sources.",
        ),
      );
      cursor.mapTo(path);
      continue;
    }
    if (base === "path") {
      reject(
        "This context entry needs a COPY appended to a Dockerfile on disk; conversion does not read or edit that file.",
        "Add a COPY for this entry to the Dockerfile, using the project-relative source and intended destination.",
      );
      continue;
    }
    if (base === undefined) {
      reject(
        "This image context entry has no base image or Dockerfile to copy into.",
        "Set image.imagefile to a base image reference, or move the COPY into an explicit Dockerfile.",
      );
      continue;
    }
    const target = entry.target || (entry.destination ?? entry.dest) || source;
    if (typeof target !== "string" || hasUnsafePathSyntax(target)) {
      reject("This image context entry needs a literal container destination.");
      continue;
    }
    const splitOwner = Boolean(entry.user && entry.group);
    const owner =
      splitOwner && isScalar(entry.user) && isScalar(entry.group)
        ? `${entry.user}:${entry.group}`
        : entry.owner || entry.user;
    const mode = entry.perms || entry.permissions;
    if (
      (splitOwner && (!isScalar(entry.user) || !isScalar(entry.group))) ||
      (owner && (!isScalar(owner) || !OWNER.test(String(owner)))) ||
      (mode && (!isScalar(mode) || !MODE.test(String(mode))))
    ) {
      reject(
        "This image context entry needs a literal user or user:group and an octal permission mode.",
        "Use COPY --chown and --chmod with a valid owner and octal mode in your Dockerfile.",
      );
      continue;
    }
    const normalizedTarget = posix.resolve("/", target);
    renamed ||= posix.resolve("/", relative) !== normalizedTarget;
    const destination =
      target.endsWith("/") && normalizedTarget !== "/" ? `${normalizedTarget}/` : normalizedTarget;
    const options = [
      ...(owner && isScalar(owner) ? [`--chown=${owner}`] : []),
      ...(mode && isScalar(mode) ? [`--chmod=${mode}`] : []),
    ];
    copies.push(["COPY", ...options, JSON.stringify([relative, destination])].join(" "));
    for (const field of [
      "source",
      "src",
      "target",
      "destination",
      "dest",
      "owner",
      "permissions",
      "perms",
      "user",
      "group",
      "instructions",
    ]) {
      cursor.mapTo([...path, field]);
    }
    if (entry.group && !entry.user) {
      diagnostics.push(
        cursor.dropTree(
          [...path, "group"],
          "Lando 3 ignored group without user on this image context entry.",
          "Use an explicit COPY --chown=user:group if the file needs that group.",
        ),
      );
    }
    for (const field of IGNORED_FIELDS) {
      if (Object.hasOwn(entry, field))
        diagnostics.push(
          cursor.dropTree(
            [...path, field],
            `Lando 3 did not use ${field} when staging this image context source.`,
            "Put the intended behavior in the Dockerfile or prepare the source file in the project.",
          ),
        );
    }
    cursor.take(path);
    diagnostics.push(
      rewrittenServiceKey({
        ctx: cursor.ctx,
        relative: path,
        message: "Converted this project source to a Dockerfile COPY instruction.",
        remediation: "Keep the source in the build context.",
      }),
    );
  }
  return { copies, renamed, diagnostics };
};
