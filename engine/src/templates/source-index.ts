import { ValidationIssue, validationIssuesFromCause } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { visit } from "jsonc-parser";
import { parse } from "semver";

const bareName = /^[a-z0-9][a-z0-9-]*$/u;
const npmName = /^(?:@[a-z0-9_-][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u;
const subdirSegment = /^[a-zA-Z0-9._-]+$/u;
const reservedDeviceSegment = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu;
const hex = /^[a-f0-9]+$/u;

export const SOURCE_INDEX_MAX_BYTES = 1024 * 1024;
const maxEntries = 512;
const maxSummaryLength = 512;
const maxMemberNameLength = 64;

const checkedString = (check: (value: string) => boolean, message: string) =>
  Schema.String.check(Schema.makeFilter((value) => check(value) || message));

const hexDigest = (length: number, label: string) =>
  checkedString(
    (value) => value.length === length && hex.test(value),
    `Expected ${label} as ${length} lowercase hexadecimal characters.`,
  );

const isGitUrl = (value: string): boolean => {
  const scheme = "https://";
  const pathStart = value.indexOf("/", scheme.length);
  if (!value.startsWith(scheme) || pathStart <= scheme.length || /[\s\p{Cc}\\%@?#]/u.test(value)) {
    return false;
  }
  const url = URL.parse(value);
  // Comparing the path rejects normalization of dot segments.
  return url !== null && url.pathname !== "/" && value.slice(pathStart) === url.pathname;
};

const Subdir = Schema.String.check(
  Schema.makeFilter((value) => {
    const segments = value.split("/");
    if (segments.some((segment) => !subdirSegment.test(segment) || segment.endsWith("."))) {
      return "Expected a relative subdirectory with nonempty slash-separated segments and no trailing dots.";
    }
    return (
      !segments.some((segment) => reservedDeviceSegment.test(segment)) ||
      "Subdirectory segments cannot use Windows device names such as CON or COM1, including with extensions."
    );
  }),
);

const GitLocator = Schema.Struct({
  kind: Schema.Literal("git"),
  url: checkedString(
    isGitUrl,
    "Expected an HTTPS Git repository URL with an unencoded path and without credentials, query, or fragment.",
  ),
  commit: hexDigest(40, "a full Git commit"),
  subdir: Schema.optionalKey(Subdir),
});

const NpmIntegrity = Schema.Union([
  Schema.Struct({ algorithm: Schema.Literal("sha256"), hex: hexDigest(64, "SHA-256 integrity") }),
  Schema.Struct({ algorithm: Schema.Literal("sha384"), hex: hexDigest(96, "SHA-384 integrity") }),
  Schema.Struct({ algorithm: Schema.Literal("sha512"), hex: hexDigest(128, "SHA-512 integrity") }),
]).annotate({ message: 'Expected a tarball integrity pin with algorithm "sha256", "sha384", or "sha512".' });

const NpmLocator = Schema.Struct({
  kind: Schema.Literal("npm"),
  name: checkedString(
    (value) =>
      value.length <= 214 && npmName.test(value) && value !== "node_modules" && value !== "favicon.ico",
    "Expected an npm package name, optionally scoped.",
  ),
  version: checkedString((value) => {
    const version = parse(value);
    return (
      version !== null &&
      version.format() + (version.build.length === 0 ? "" : `+${version.build.join(".")}`) === value
    );
  }, "Expected a canonical exact npm version, including any prerelease or build suffix."),
  integrity: NpmIntegrity,
  subdir: Schema.optionalKey(Subdir),
});

const Entry = Schema.Struct({
  name: checkedString((value) => bareName.test(value), "Expected a bare name matching [a-z0-9][a-z0-9-]*."),
  kind: Schema.Literals(["template", "recipe"]),
  summary: checkedString(
    (value) => value.length <= maxSummaryLength,
    `Expected a summary of at most ${maxSummaryLength} UTF-16 code units.`,
  ).check(
    Schema.makeFilter(
      (value) =>
        (/\S/u.test(value) && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) ||
        "Expected a nonblank, single-line summary without control characters.",
    ),
  ),
  locator: Schema.Union([GitLocator, NpmLocator]).annotate({
    message: 'Expected a pinned locator with kind "git" or "npm".',
  }),
  runnableDigest: hexDigest(64, "a SHA-256 runnable digest"),
});

const Document = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  entries: Schema.Array(Entry),
});
const decodeDocument = Schema.decodeUnknownResult(Document, { onExcessProperty: "error", errors: "first" });

type JsonPath = readonly (string | number)[];

const isExpectedMember = (path: JsonPath, name: string): boolean => {
  if (path.length === 0) return Object.hasOwn(Document.fields, name);
  if (path[0] !== "entries" || typeof path[1] !== "number") return false;
  if (path.length === 2) return Object.hasOwn(Entry.fields, name);
  if (path[2] !== "locator") return false;
  if (path.length === 3)
    return Object.hasOwn(GitLocator.fields, name) || Object.hasOwn(NpmLocator.fields, name);
  return path.length === 4 && path[3] === "integrity" && Object.hasOwn(NpmIntegrity.members[0].fields, name);
};

const expectedPath = (path: JsonPath): JsonPath => {
  const unknown = path.findIndex(
    (part, index) => typeof part === "string" && !isExpectedMember(path.slice(0, index), part),
  );
  return unknown === -1 ? path : path.slice(0, unknown);
};

export class SourceIndexDecodeError extends Schema.TaggedError<SourceIndexDecodeError>()(
  "SourceIndexDecodeError",
  {
    kind: Schema.Literals(["invalid-json", "invalid-index", "duplicate-name"]),
    message: Schema.String,
    issues: Schema.Array(ValidationIssue),
    remediation: Schema.String,
  },
) {}

const invalid = (kind: SourceIndexDecodeError["kind"], issue: ValidationIssue) =>
  new SourceIndexDecodeError({
    kind,
    message: "Invalid reviewed source index (1 issue).",
    issues: [issue],
    remediation: "Correct the reviewed source index and retry.",
  });

const isMetadataMember = (parent: JsonPath, name: string) =>
  parent[0] === "entries" &&
  typeof parent[1] === "number" &&
  ((parent.length === 2 && name === "metadata") || (parent.length === 3 && parent[2] === "metadata"));

function readJson(json: string): unknown {
  const objects: Set<string>[] = [];
  let unknownProperty: ValidationIssue | undefined;
  // Native JSON parsing checks syntax but silently overwrites duplicate object members.
  // Bound the visitor's recursion by the deepest container in the wire schema.
  const checkDepth = (path: JsonPath, line: number, character: number) => {
    if (path.length > 4) {
      throw invalid("invalid-index", {
        path: expectedPath(path),
        message: `Unexpected nested JSON object or array at line ${line + 1}, column ${character + 1}.`,
      });
    }
  };
  visit(
    json,
    {
      onError: (_error, _offset, _length, line, character) => {
        throw invalid("invalid-json", {
          path: [],
          message: `Invalid JSON at line ${line + 1}, column ${character + 1}.`,
        });
      },
      onObjectBegin: (_offset, _length, line, character, path) => {
        checkDepth(path(), line, character);
        objects.push(new Set());
      },
      onArrayBegin: (_offset, _length, line, character, path) => checkDepth(path(), line, character),
      onObjectEnd: () => {
        objects.pop();
      },
      onObjectProperty: (name, _offset, _length, line, character, path) => {
        const parent = path();
        const position = `line ${line + 1}, column ${character + 1}`;
        if (name.length > maxMemberNameLength) {
          throw invalid("invalid-index", {
            path: expectedPath(parent),
            message: `JSON property names may use at most ${maxMemberNameLength} UTF-16 code units (${position}).`,
          });
        }
        const members = objects.at(-1);
        if (members?.has(name)) {
          throw invalid("invalid-json", {
            path: expectedPath([...parent, name]),
            message: `Duplicate JSON property at ${position}.`,
          });
        }
        members?.add(name);
        if (isMetadataMember(parent, name)) return;
        if (unknownProperty === undefined && !isExpectedMember(parent, name)) {
          unknownProperty = { path: expectedPath(parent), message: `Unknown JSON property at ${position}.` };
        }
      },
    },
    { disallowComments: true, allowTrailingComma: false },
  );
  const value: unknown = JSON.parse(json);
  // Syntax and duplicate-key errors take precedence over an unknown member.
  if (unknownProperty !== undefined) throw invalid("invalid-index", unknownProperty);
  return value;
}

const isDisplayText = Schema.is(Entry.fields.summary);

// Strip only validated display text from the private parse result before strict v1 decoding.
function discardMetadata(entries: unknown[]): ValidationIssue | undefined {
  for (const [position, entry] of entries.entries()) {
    if (typeof entry !== "object" || entry === null || !("metadata" in entry)) continue;
    const { metadata, ...fields } = entry;
    if (
      typeof metadata !== "object" ||
      metadata === null ||
      Array.isArray(metadata) ||
      !Object.values(metadata).every(isDisplayText)
    ) {
      return {
        path: ["entries", position, "metadata"],
        message: "Expected a metadata object with values that satisfy the summary rules.",
      };
    }
    entries[position] = fields;
  }
  return undefined;
}

export type SourceIndexEntry = typeof Entry.Type;

export type SourceIndexLookup =
  | { readonly status: "found"; readonly entry: SourceIndexEntry }
  | { readonly status: "missing" }
  | { readonly status: "invalid-name" };

export interface SourceIndex {
  readonly entries: readonly SourceIndexEntry[];
  readonly lookup: (name: string) => SourceIndexLookup;
}

/** Decode the whole index before exposing any coordinates. Lookup accepts a bare name. */
export const decodeSourceIndex = Effect.fnUntraced(function* (json: string) {
  if (json.length > SOURCE_INDEX_MAX_BYTES || Buffer.byteLength(json, "utf8") > SOURCE_INDEX_MAX_BYTES) {
    return yield* invalid("invalid-index", {
      path: [],
      message: `Expected a JSON document of at most ${SOURCE_INDEX_MAX_BYTES} UTF-8 bytes.`,
    });
  }
  const value = yield* Effect.try({
    try: () => readJson(json),
    catch: (cause) =>
      cause instanceof SourceIndexDecodeError
        ? cause
        : invalid("invalid-json", { path: [], message: "Expected a valid JSON document." }),
  });
  if (typeof value === "object" && value !== null && "entries" in value && Array.isArray(value.entries)) {
    if (value.entries.length > maxEntries) {
      return yield* invalid("invalid-index", {
        path: ["entries"],
        message: `Expected at most ${maxEntries} entries.`,
      });
    }
    const issue = discardMetadata(value.entries);
    if (issue) return yield* invalid("invalid-index", issue);
  }
  const result = decodeDocument(value);
  if (result._tag === "Failure") {
    const [issue] = validationIssuesFromCause(result.failure, { input: value });
    return yield* invalid("invalid-index", issue ?? { path: [], message: "Expected a valid index." });
  }

  const positions = new Map<string, number>();
  const { entries } = result.success;
  for (const [position, entry] of entries.entries()) {
    const first = positions.get(entry.name);
    if (first !== undefined) {
      return yield* invalid("duplicate-name", {
        path: ["entries", position, "name"],
        message: `Already used by entries[${first}].name. Each name must be unique across templates and recipes.`,
      });
    }
    if (entry.locator.kind === "npm") Object.freeze(entry.locator.integrity);
    Object.freeze(entry.locator);
    Object.freeze(entry);
    positions.set(entry.name, position);
  }
  return Object.freeze<SourceIndex>({
    entries: Object.freeze(entries),
    lookup(name) {
      if (!bareName.test(name)) return { status: "invalid-name" };
      const position = positions.get(name);
      const entry = position === undefined ? undefined : entries[position];
      return entry === undefined ? { status: "missing" } : { status: "found", entry };
    },
  });
});
