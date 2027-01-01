import { dirname } from "node:path";
import { parseMinimalYaml } from "@lando/paths/yaml-min";
import { LandofileWriteValidationError } from "@lando/sdk/errors";
import { parseLandofile } from "@lando/sdk/landofile";
import {
  type CommandWarning,
  type ValidationIssue,
  type ValidationIssuePath,
  validationIssue,
} from "@lando/sdk/schema";
import { LANDOFILE_YAML_POLICY, PLAIN_YAML_POLICY, type YamlReadPolicy } from "@lando/sdk/yaml";
import { Effect, Result } from "effect";
import { preexistingConfigIssuesWarning } from "../config/config-warnings.ts";
import { captureCommandWarnings } from "../services/command-warnings.ts";
import {
  type ReplacementDiagnostics,
  ReplacementPolicyDiagnostics,
} from "../services/landofile-replacement-diagnostics.ts";
import { republishCommandWarnings } from "../services/republish-command-warnings.ts";
import type { ConfigSchemaName } from "./key-schema.ts";
import type { ConfigWriteAdvice } from "./write-advice.ts";
import { originalIssueSelector, partitionWriteIssues } from "./write-issues";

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
      readonly decode: (tree: unknown, candidateText?: string) => D | Effect.Effect<D, E, R>;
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
> = Validation<D, EAfter | EParse, R> &
  ConfigWriteAdvice & {
    /** Persisted text, never the seeded editor buffer. An absent file reads as empty text. */
    readonly readText: Effect.Effect<string, ERead, R>;
    readonly syntax: DocumentSyntax<EParse, R>;
    readonly afterDecode?: (decoded: D) => EAfter | undefined;
    /** Schema that describes this document's keys; set failures name what the written key takes. */
    readonly schema?: ConfigSchemaName | undefined;
    readonly writeText: (file: string, text: string) => Effect.Effect<void, EWrite, R>;
  };

export const resolveDocumentEffect = <A, E, R>(value: A | Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.isEffect(value) ? value : Effect.succeed(value);

type Revision = { readonly text: string; readonly tree: unknown };

const validateRevision = <D, E, R>(
  validation: Validation<D, E, R>,
  revision: Revision,
  role: "candidate" | "baseline",
) =>
  Effect.suspend(() => {
    if (validation.validateText) return resolveDocumentEffect(validation.validateText(revision.text));
    const decode = role === "baseline" ? (validation.decodeBaseline ?? validation.decode) : validation.decode;
    return resolveDocumentEffect(decode(revision.tree, role === "candidate" ? revision.text : undefined));
  });

export const validateWrite = Effect.fnUntraced(function* <
  D extends Result.Result<unknown, readonly ValidationIssue[]>,
  E,
  R,
>(
  document: Validation<D, E, R> & { readonly file: string; readonly dryRun: boolean },
  change: {
    readonly original: Revision;
    readonly candidate: Revision;
    readonly paths: readonly ValidationIssuePath[];
    readonly redactDiagnostics?: ReplacementDiagnostics | undefined;
    readonly indexedWarningSelectors?: boolean;
  },
  baseline?: readonly ValidationIssue[],
) {
  const { redactDiagnostics } = change;
  const evaluate = (revision: Revision, role: "candidate" | "baseline") => {
    const validation = validateRevision(document, revision, role);
    return captureCommandWarnings(
      redactDiagnostics === undefined
        ? validation
        : validation.pipe(Effect.provideService(ReplacementPolicyDiagnostics, redactDiagnostics)),
    );
  };
  const evaluated = yield* evaluate(change.candidate, "candidate");
  const decoded = evaluated.value;
  const issues = Result.isFailure(decoded) ? decoded.failure : [];
  let existing = baseline;
  if (Result.isFailure(decoded) && existing === undefined) {
    const { value } = yield* evaluate(change.original, "baseline");
    existing = Result.isFailure(value) ? value.failure : [];
  }
  const { blocking, remaining } = partitionWriteIssues(issues, existing ?? [], {
    paths: change.paths,
    indexedSelectors: change.indexedWarningSelectors === true,
  });
  const stored = (issue: ValidationIssue) =>
    originalIssueSelector(issue, change.original.tree, document.file);
  return {
    decoded,
    remainingIssues: document.dryRun ? remaining.map(stored) : remaining,
    baseline: existing,
    blocking: blocking.map(stored),
    indexedWarningSelectors: change.indexedWarningSelectors,
    warnings: evaluated.warnings,
    omitted: evaluated.omitted,
  };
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
    readonly remainingIssues?: readonly ValidationIssue[];
    readonly indexedWarningSelectors?: boolean | undefined;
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
      ...(mutation.remainingIssues?.length
        ? [
            preexistingConfigIssuesWarning(
              input.file,
              mutation.remainingIssues,
              mutation.indexedWarningSelectors,
            ),
          ]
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
