import { isAbsolute, resolve, win32 } from "node:path";
import { expandHostHomePath } from "@lando/paths";
import { LandofileValidationError } from "@lando/sdk/errors";
import {
  type ComposeVolumeEntry,
  InlineMountPlan,
  type LandofileShape,
  type MountInput,
  type MountPlan,
  type ValidationIssuePath,
  landoAppStoreName,
  landoServiceStorageName,
  parseShortVolume,
  validationIssue,
} from "@lando/sdk/schema";
import { Schema, SchemaIssue } from "effect";
import type { AuthoredStorageInfo } from "./service-types.ts";
import { plannedContainerDestination } from "./storage.ts";

export interface CompiledAuthoredMount {
  readonly mount: MountPlan;
  readonly storage?: AuthoredStorageInfo;
}

export interface MountAuthoringContext {
  readonly appRoot: string;
  readonly appSlug: string;
  /** Service identity used for diagnostics and issue paths. */
  readonly serviceName: string;
  /** Service whose name keys service-scoped stores; defaults to `serviceName`. */
  readonly storeOwner?: string;
  readonly configs?: LandofileShape["configs"];
  /** Files where Lando binds its own commands in this service beyond the helper's; an exact mount at one is refused. */
  readonly commandTargets?: ReadonlyArray<string>;
}

export const mountInputError = (
  context: MountAuthoringContext,
  paths: readonly ValidationIssuePath[],
  message: string,
  remediation: string,
): LandofileValidationError =>
  new LandofileValidationError({
    message,
    remediation,
    file: context.appRoot,
    issues: paths.map((path) => validationIssue(path, message, remediation)),
  });

export const isAppRelativeSource = (source: string): boolean =>
  !source.startsWith("~") && !isAbsolute(source) && !win32.isAbsolute(source) && !/^[A-Za-z]:/u.test(source);

export const bindSource = (source: string, appRoot: string): string => {
  const expanded = expandHostHomePath(source);
  if (isAbsolute(expanded) || win32.isAbsolute(expanded)) return expanded;
  return /^[A-Za-z]:[\\/]/u.test(appRoot) || appRoot.startsWith("\\\\")
    ? win32.resolve(appRoot, expanded)
    : resolve(appRoot, expanded);
};

export const normalizeTmpfs = (
  input: { readonly target: MountPlan["target"]; readonly readOnly: boolean; readonly options?: string },
  context: MountAuthoringContext,
  path: ValidationIssuePath,
): MountPlan | LandofileValidationError => {
  const tokens = (input.options ?? "").split(",").filter((token) => token.length > 0);
  if (tokens.includes("ro") && tokens.includes("rw"))
    return mountInputError(
      context,
      [path],
      "Tmpfs options cannot contain both ro and rw.",
      "Choose either ro or rw for this tmpfs mount.",
    );
  const options = tokens.filter((token) => token !== "ro" && token !== "rw").join(",");
  return {
    type: "tmpfs",
    origin: "authored",
    target: input.target,
    readOnly: tokens.includes("ro") || (!tokens.includes("rw") && input.readOnly),
    ...(options.length === 0 ? {} : { options }),
  };
};

/** Permission bits from an octal string or a number, or undefined when the value is neither. */
export const permissionMode = (mode: number | string): number | undefined => {
  const bits = typeof mode === "number" ? mode : /^[0-7]+$/u.test(mode) ? Number.parseInt(mode, 8) : -1;
  return Number.isInteger(bits) && bits >= 0 && bits <= 0o7777 ? bits : undefined;
};

const INLINE_DEFAULT_MODE = 0o444;
const isInlineContent = Schema.is(InlineMountPlan.fields.content);
const isInlineMode: (mode: number) => boolean = Schema.is(InlineMountPlan.fields.mode);

/** Lower text written in the Landofile, by an inline mount or a config grant, to a planned file. */
export const compileInlineMount = (
  context: MountAuthoringContext,
  input: {
    readonly target: MountPlan["target"];
    readonly content: string;
    readonly mode: number | string | undefined;
  },
  paths: { readonly content: ValidationIssuePath; readonly mode: ValidationIssuePath },
): InlineMountPlan | LandofileValidationError => {
  if (!isInlineContent(input.content))
    return mountInputError(
      context,
      [paths.content],
      `The inline content for ${input.target} must be UTF-8 text of at most 64 KiB.`,
      "Keep a larger or binary file on the host and mount it with source, or with configs.<name>.file.",
    );
  const mode = input.mode === undefined ? INLINE_DEFAULT_MODE : permissionMode(input.mode);
  if (mode === undefined || !isInlineMode(mode))
    return mountInputError(
      context,
      [paths.mode],
      `The mode for ${input.target} must let the owner read the file and nobody write it (0400 to 0555)${mode === undefined ? "" : `; this one is octal 0${mode.toString(8)}`}.`,
      'Use a mode such as 0444, or 0555 for a script. In YAML, write it with a leading zero or as a quoted octal string such as "0444".',
    );
  return {
    type: "inline",
    origin: "authored",
    target: input.target,
    content: input.content,
    mode,
    readOnly: true,
  };
};

export const classifyMount = (
  input: MountInput | ComposeVolumeEntry,
  context: MountAuthoringContext,
  path: ValidationIssuePath,
): CompiledAuthoredMount | LandofileValidationError => {
  let entry: Exclude<MountInput, string> | ComposeVolumeEntry;
  try {
    entry = typeof input === "string" ? parseShortVolume(input) : input;
  } catch (cause) {
    if (!(cause instanceof SchemaIssue.InvalidValue)) throw cause;
    return mountInputError(
      context,
      [path],
      new Schema.SchemaError(cause).message,
      "Use source:target[:mode] mount syntax.",
    );
  }
  const target = plannedContainerDestination(entry.target, context.appRoot, path);
  if (target instanceof LandofileValidationError) return target;
  if (entry.type === "inline") {
    const mount = compileInlineMount(
      context,
      { target, content: entry.content, mode: entry.mode },
      { content: [...path, "content"], mode: [...path, "mode"] },
    );
    return mount instanceof LandofileValidationError ? mount : { mount };
  }
  const type = entry.type ?? "bind";
  if (type !== "bind" && entry.createHostPath !== undefined) {
    return mountInputError(
      context,
      [[...path, "createHostPath"]],
      "Mount createHostPath applies only to bind mounts.",
      "Remove createHostPath or change this mount to a host bind.",
    );
  }
  const excludes = "excludes" in entry ? entry.excludes : undefined;
  const includes = "includes" in entry ? entry.includes : undefined;
  if (type !== "bind" && (excludes !== undefined || includes !== undefined))
    return mountInputError(
      context,
      [path],
      "Mount excludes and includes apply only to bind mounts.",
      "Remove excludes/includes or change this mount to a host bind.",
    );
  for (const [key, entries] of [
    ["excludes", excludes],
    ["includes", includes],
  ] as const) {
    if (entries?.some((value) => value.startsWith("!")))
      return mountInputError(
        context,
        [[...path, key]],
        "Mount excludes and includes do not accept ! entries.",
        "Move negated excludes to includes and remove the ! prefix.",
      );
  }
  switch (type) {
    case "bind":
      if (entry.source === undefined)
        return mountInputError(
          context,
          [path],
          `Bind mount at ${target} requires a source.`,
          "Set source to a host path.",
        );
      return {
        mount: {
          type,
          origin: "authored",
          target,
          source: bindSource(entry.source, context.appRoot),
          ...(isAppRelativeSource(entry.source) ? { relativeTo: "app" } : {}),
          readOnly: entry.readOnly ?? false,
          realization: "passthrough",
          ...(entry.createHostPath === false ? { createHostPath: false } : {}),
          ...(excludes === undefined ? {} : { excludes }),
          ...(includes === undefined ? {} : { includes }),
        },
      };
    case "volume":
      return {
        mount: {
          type,
          origin: "authored",
          target,
          store:
            entry.source === undefined
              ? landoServiceStorageName(context.appSlug, context.storeOwner ?? context.serviceName, target)
              : landoAppStoreName(context.appSlug, entry.source),
          readOnly: entry.readOnly ?? false,
          ...("subpath" in entry && entry.subpath !== undefined ? { subpath: entry.subpath } : {}),
        },
        storage: { scope: entry.source === undefined ? "service" : "app", kind: "data" },
      };
    case "tmpfs": {
      const tmpfs = "tmpfs" in entry ? entry.tmpfs : undefined;
      const options = [
        tmpfs?.size === undefined ? undefined : `size=${tmpfs.size}`,
        tmpfs?.mode === undefined ? undefined : `mode=${tmpfs.mode.toString(8)}`,
      ]
        .filter((token) => token !== undefined)
        .join(",");
      const mount = normalizeTmpfs({ target, readOnly: entry.readOnly ?? false, options }, context, path);
      return mount instanceof LandofileValidationError ? mount : { mount };
    }
  }
};
