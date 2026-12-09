import { dirname } from "node:path";
import { parseMinimalYaml } from "@lando/paths/yaml-min";
import { LandofileWriteValidationError } from "@lando/sdk/errors";
import { parseLandofile } from "@lando/sdk/landofile";
import { type CommandWarning, type ValidationIssue, validationIssue } from "@lando/sdk/schema";
import { LANDOFILE_YAML_POLICY, PLAIN_YAML_POLICY, type YamlReadPolicy } from "@lando/sdk/yaml";
import { Effect, Result } from "effect";
import { preexistingConfigIssuesWarning } from "../config/config-warnings.ts";
import { republishCommandWarnings } from "../services/republish-command-warnings.ts";
import type { ConfigSchemaName } from "./key-schema.ts";

export interface DocumentSyntax<E, R> {
  readonly policy: YamlReadPolicy;
  readonly parse: (text: string) => Record<string, unknown> | Effect.Effect<Record<string, unknown>, E, R>;
}

export const configYamlSyntax = { policy: PLAIN_YAML_POLICY, parse: parseMinimalYaml };
export const landofileSyntax = (file: string, cwd = dirname(file)) => ({
  policy: LANDOFILE_YAML_POLICY,
  parse: (content: string) => parseLandofile({ file, cwd, content }),
});

type Validation<D, E, R> =
  | { readonly validateText: (text: string) => D | Effect.Effect<D, E, R> }
  | {
      readonly validateText?: undefined;
      readonly decode: (tree: unknown) => D | Effect.Effect<D, E, R>;
      /** Compare pre-existing issues without reporting other sources' warnings. */
      readonly decodeBaseline?: (tree: unknown) => D | Effect.Effect<D, E, R>;
    };

export type ConfigDocument<
  D extends Result.Result<unknown, readonly ValidationIssue[]>,
  ERead,
  EWrite,
  EAfter = never,
  R = never,
  EParse = never,
> = Validation<D, EAfter | EParse, R> & {
  readonly file: string;
  /** Persisted text, never the seeded editor buffer. An absent file reads as empty text. */
  readonly readText: Effect.Effect<string, ERead, R>;
  readonly syntax: DocumentSyntax<EParse, R>;
  /** The command namespace for this document, such as `lando app:config`; refusals name its verbs. */
  readonly configCommand: string;
  readonly afterDecode?: (decoded: D) => EAfter | undefined;
  /** Schema that describes this document's keys; set failures name what the written key takes. */
  readonly schema?: ConfigSchemaName | undefined;
  readonly writeText: (file: string, text: string) => Effect.Effect<void, EWrite, R>;
};

export const resolveDocumentEffect = <A, E, R>(value: A | Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.isEffect(value) ? value : Effect.succeed(value);

export const validateRevision = <D, E, R>(
  validation: Validation<D, E, R>,
  revision: { readonly text: string; readonly tree: unknown },
  role: "candidate" | "baseline",
) =>
  Effect.suspend(() => {
    if (validation.validateText) return resolveDocumentEffect(validation.validateText(revision.text));
    const decode = role === "baseline" ? (validation.decodeBaseline ?? validation.decode) : validation.decode;
    return resolveDocumentEffect(decode(revision.tree));
  });

export const persistMutation = Effect.fnUntraced(function* <
  D extends Result.Result<unknown, readonly ValidationIssue[]>,
  ERead,
  EWrite,
  EAfter = never,
  R = never,
  EParse = never,
>(
  input: ConfigDocument<D, ERead, EWrite, EAfter, R, EParse>,
  mutation: {
    readonly text: string;
    readonly shouldWrite: boolean;
    readonly decoded: D;
    readonly warnings?: readonly CommandWarning[];
    /** What the winning evaluation's own bound dropped, added to the invocation's count. */
    readonly omitted: number;
  },
): Effect.fn.Return<void, EAfter | EWrite, R> {
  const afterError = input.afterDecode?.(mutation.decoded);
  if (afterError !== undefined) return yield* Effect.fail(afterError);
  if (mutation.shouldWrite) yield* input.writeText(input.file, mutation.text);
  yield* republishCommandWarnings(
    [
      ...(mutation.warnings ?? []),
      ...(Result.isFailure(mutation.decoded)
        ? [preexistingConfigIssuesWarning(input.file, mutation.decoded.failure)]
        : []),
    ],
    { omitted: mutation.omitted },
  );
});

export const noEditorError = (file: string): LandofileWriteValidationError =>
  new LandofileWriteValidationError({
    message: "No editor is configured.",
    file,
    issues: [validationIssue([], "Neither $VISUAL nor $EDITOR is set.")],
    remediation: "Set `$VISUAL` or `$EDITOR`, or pass `--editor <bin>`.",
  });

export const editorFailedError = (
  file: string,
  reason: string,
  remediation: string,
): LandofileWriteValidationError =>
  new LandofileWriteValidationError({
    message: `The editor session failed: ${reason}`,
    file,
    issues: [validationIssue([], reason)],
    remediation,
  });
