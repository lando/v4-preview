import { LandofileValidationError } from "@lando/sdk/errors";
import { encodeExpressionLiteral } from "@lando/sdk/expressions";
import {
  type ValueOrigins,
  type ValueWithOrigins,
  directivePathProblem,
  isLandofileOverride,
  isLandofileReset,
  isMergeDirective,
  isPlainRecord,
  override,
} from "@lando/sdk/landofile";
import { Effect } from "effect";
import type { AuthoredOrigin } from "../provenance.ts";

export type PreparedOverlay = ValueWithOrigins<AuthoredOrigin> & { readonly value: Record<string, unknown> };
const emptyChildren: ReadonlyMap<string | number, ValueOrigins<AuthoredOrigin>> = new Map();
interface AuthoredCursor {
  readonly value: unknown;
  readonly path: readonly (string | number)[];
  readonly generatedPath?: readonly (string | number)[];
}

export const prepareOverlay = Effect.fnUntraced(function* (
  value: unknown,
  source: Omit<AuthoredOrigin, "path"> & { readonly path?: AuthoredOrigin["path"] },
  authored: unknown = value,
  wholeFileLando = false,
): Effect.fn.Return<PreparedOverlay, LandofileValidationError> {
  const fail = (path: readonly (string | number)[], message: string): never => {
    const remediation = "Correct the authored value or override its containing mapping.";
    throw new LandofileValidationError({
      file: source.file,
      message,
      remediation,
      issues: [{ path, message, suggestion: remediation, source: { ...source, path } }],
    });
  };
  return yield* Effect.try({
    try: () => {
      let nodes = 0;
      const childCursor = (cursor: AuthoredCursor, key: string | number): AuthoredCursor => {
        if (cursor.generatedPath !== undefined)
          return { ...cursor, generatedPath: [...cursor.generatedPath, key] };
        const plain = isLandofileOverride(cursor.value) ? cursor.value.value : cursor.value;
        if (Array.isArray(plain) && typeof key === "number" && key < plain.length)
          return { value: plain[key], path: [...cursor.path, key] };
        if (isPlainRecord(plain)) {
          if (wholeFileLando && typeof key === "string") {
            // A longer literal key can equal another key’s escaped spelling.
            const spelling = encodeExpressionLiteral(key);
            if (spelling !== key && Object.hasOwn(plain, spelling))
              return { value: plain[spelling], path: [...cursor.path, key] };
          }
          if (Object.hasOwn(plain, key)) return { value: plain[String(key)], path: [...cursor.path, key] };
        }
        return { ...cursor, generatedPath: [key] };
      };
      const visit = (
        input: unknown,
        path: readonly (string | number)[],
        cursor: AuthoredCursor,
      ): ValueWithOrigins<AuthoredOrigin> => {
        if (++nodes > 100000 || path.length > 64) fail(cursor.path, "Landofile exceeds the document budget.");
        const authoredValue = isLandofileOverride(cursor.value) ? cursor.value.value : cursor.value;
        const origins: ValueOrigins<AuthoredOrigin> = {
          source: { ...source, path: cursor.path },
          deleted: isLandofileReset(input),
          ...(cursor.generatedPath === undefined ? {} : { generatedPath: cursor.generatedPath }),
          ...(typeof input === "string" && input !== authoredValue ? { literalText: true as const } : {}),
          ...(isMergeDirective(input) ? { replaced: true as const } : {}),
          children: emptyChildren,
        };
        if (isMergeDirective(input)) {
          if (path.length === 0 || typeof path.at(-1) === "number")
            fail(cursor.path, "Directives require a mapping member.");
          const problem = directivePathProblem(value, path);
          if (problem !== undefined) fail(cursor.path, problem);
          if (Reflect.ownKeys(input).length !== (isLandofileOverride(input) ? 2 : 1))
            fail(cursor.path, "Malformed directive wrapper.");
          if (!isLandofileOverride(input)) return { value: input, origins };
          if (isMergeDirective(input.value)) fail(cursor.path, "A directive cannot wrap another directive.");
          const payload = visit(input.value, path, cursor);
          return { value: override(payload.value), origins: { ...payload.origins, replaced: true } };
        }
        if (Array.isArray(input)) {
          const children = new Map<string | number, ValueOrigins<AuthoredOrigin>>();
          const values = input.map((entry, index) => {
            const child = visit(entry, [...path, index], childCursor(cursor, index));
            children.set(index, child.origins);
            return child.value;
          });
          return { value: values, origins: { ...origins, children } };
        }
        if (isPlainRecord(input)) {
          const children = new Map<string | number, ValueOrigins<AuthoredOrigin>>();
          const entries = Object.entries(input).map(([key, entry]) => {
            const child = visit(entry, [...path, key], childCursor(cursor, key));
            children.set(key, child.origins);
            return [key, child.value];
          });
          return { value: Object.fromEntries(entries), origins: { ...origins, children } };
        }
        if (
          input === null ||
          input === undefined ||
          typeof input === "string" ||
          typeof input === "boolean" ||
          (typeof input === "number" && Number.isFinite(input))
        )
          return { value: input, origins };
        return fail(cursor.path, "Landofile values must be finite plain data.");
      };
      if (!isPlainRecord(value) || isMergeDirective(value)) fail([], "Landofile must be a mapping.");
      const prepared = visit(value, [], { value: authored, path: source.path ?? [] });
      if (!isPlainRecord(prepared.value)) return fail([], "Landofile must be a mapping.");
      return { value: prepared.value, origins: prepared.origins };
    },
    catch: (cause) =>
      cause instanceof LandofileValidationError
        ? cause
        : new LandofileValidationError({
            file: source.file,
            message: "Landofile contains an invalid or cyclic document.",
            remediation: "Use a bounded plain-data Landofile mapping.",
            issues: [],
          }),
  });
});
