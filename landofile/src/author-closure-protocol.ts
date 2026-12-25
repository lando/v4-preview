import { isAbsolute, normalize } from "node:path";
import { Schema } from "effect";

export const AUTHOR_LIMITS = {
  packages: 64,
  aliases: 256,
  "script visits": 2_048,
  "literal edges": 4_096,
  "bytes per input": 8 * 1024 * 1024,
  "bytes read": 32 * 1024 * 1024,
  "traversal levels": 64,
  "protocol bytes": 1024 * 1024,
  milliseconds: 5_000,
} as const;

export const isPortableAuthorPath = (path: string): boolean =>
  path
    .split("/")
    .every(
      (part) =>
        part !== "" &&
        !/[<>:"\\|?*\p{Cc}]/u.test(part) &&
        !/[ .]$/u.test(part) &&
        !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part),
    );

const absolutePath = Schema.String.check(
  Schema.makeFilter((path) => isAbsolute(path) && normalize(path) === path && !path.includes("\0")),
);
const portablePath = Schema.String.check(Schema.makeFilter(isPortableAuthorPath));

export const AuthorRequest = Schema.Struct({
  appRoot: absolutePath,
  tsLayers: Schema.Array(portablePath),
  explicitExcludes: Schema.Array(Schema.String),
  omittedLayers: Schema.Array(portablePath),
  hostSpecifiers: Schema.Array(Schema.String),
  scanOnly: Schema.optionalKey(Schema.Boolean),
});
export type AuthorRequest = typeof AuthorRequest.Type;

const AuthorEdge = Schema.Struct({
  importer: absolutePath,
  specifier: Schema.String,
  mode: Schema.Literals(["import", "require"]),
  target: absolutePath,
});
export type AuthorEdge = typeof AuthorEdge.Type;

const AuthorPackage = Schema.Struct({
  root: absolutePath,
  aliases: Schema.Array(Schema.Struct({ owner: absolutePath, relative: portablePath })),
});
export type AuthorPackage = typeof AuthorPackage.Type;

const AuthorLink = Schema.Struct({ path: absolutePath, target: absolutePath, directory: Schema.Boolean });
export type AuthorLink = typeof AuthorLink.Type;

const Observation = Schema.Struct({
  path: absolutePath,
  physical: absolutePath,
  kind: Schema.Literals(["file", "directory", "link"]),
  version: Schema.String,
});
export type Observation = typeof Observation.Type;

const AuthorClosure = Schema.Struct({
  packages: Schema.Array(AuthorPackage),
  files: Schema.Array(absolutePath),
  links: Schema.Array(AuthorLink),
  edges: Schema.Array(AuthorEdge),
  observations: Schema.Array(Observation),
});
export type AuthorClosure = typeof AuthorClosure.Type;

export const Refusal = Schema.Struct({
  reason: Schema.Literals([
    "changed",
    "excluded",
    "omitted",
    "missing",
    "layout",
    "native",
    "unsupported",
    "sandbox",
    "parse",
    "limit",
    "worker",
  ]),
  path: Schema.optionalKey(Schema.String),
  importer: Schema.optionalKey(Schema.String),
  specifier: Schema.optionalKey(Schema.String),
  rule: Schema.optionalKey(Schema.String),
  metric: Schema.optionalKey(Schema.Literals(Object.keys(AUTHOR_LIMITS))),
  limit: Schema.optionalKey(Schema.Number),
});
export type Refusal = typeof Refusal.Type;

export const AuthorReply = Schema.Union([
  Schema.TaggedStruct("resolved", { closure: AuthorClosure }),
  Schema.TaggedStruct("refused", { failure: Refusal }),
]);
export type AuthorReply = typeof AuthorReply.Type;

export class DiscoveryRefusal extends Error {
  constructor(readonly failure: Refusal) {
    super(failure.reason);
  }
}

export const limitRefusal = (
  metric: keyof typeof AUTHOR_LIMITS,
  fields: Pick<Refusal, "path" | "importer" | "specifier"> = {},
): DiscoveryRefusal =>
  new DiscoveryRefusal({ ...fields, reason: "limit", metric, limit: AUTHOR_LIMITS[metric] });

export const checkAuthorLimit = (
  metric: keyof typeof AUTHOR_LIMITS,
  actual: number,
  fields: Pick<Refusal, "path" | "importer" | "specifier">,
): void => {
  if (actual > AUTHOR_LIMITS[metric]) throw limitRefusal(metric, fields);
};
