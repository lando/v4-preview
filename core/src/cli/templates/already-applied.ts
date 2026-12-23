import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { TemplateConflictError } from "@lando/sdk/errors";
import { Effect } from "effect";
import type { ExistingFileReader } from "./existing-file";
import type { OccupiedFile, Output, checkOutput } from "./files";

const differentContent = ({ path, landoOrigin }: Output) =>
  new TemplateConflictError({
    path,
    message: `${path} already exists with different content.`,
    remediation: `To keep your version, ${
      landoOrigin === "fragment"
        ? "move it or pass a different --name"
        : "move it, or pass a different --name if the template names this file after the instance"
    }. To take the template's version, delete it and rerun.`,
  });

/**
 * Check where a planned file would go. In `--add` mode an existing regular file is not refused yet: its
 * digest and mode are returned so {@link settleOutputs} can compare them with the finished output.
 */
export const outputAdmission =
  (options: {
    readonly root: string;
    readonly mode: "new" | "add";
    readonly verifyOutput: typeof checkOutput;
    readonly existingFiles: ExistingFileReader;
  }) =>
  (path: string) =>
    options.verifyOutput(options.root, path, options.mode).pipe(
      Effect.as<OccupiedFile | undefined>(undefined),
      Effect.catchTag("TemplateConflictError", (occupied) =>
        options.mode === "new"
          ? Effect.fail(occupied)
          : options.existingFiles(path).pipe(
              mapFailures(() => occupied),
              Effect.flatMap((existing) =>
                existing === undefined
                  ? Effect.fail(occupied)
                  : Effect.succeed({ digest: existing.digest, mode: existing.mode }),
              ),
            ),
      ),
    );
export type OutputAdmission = ReturnType<typeof outputAdmission>;

/** Whether the project already holds these exact bytes at this path. */
export const isAlreadyApplied = ({ content, occupied }: Output): boolean =>
  occupied !== undefined && sha256Hex(content) === occupied.digest;

/** The mode an identical file needs when the template makes it executable and the project's copy isn't. */
const missingExecuteMode = (declared: number | undefined, current: number): number | undefined =>
  process.platform !== "win32" && ((declared ?? 0) & 0o100) !== 0 && (current & 0o100) === 0
    ? current | ((declared ?? 0) & 0o111)
    : undefined;

/**
 * Split the finished plan into files to write and paths already in place. Refuse any other existing file.
 * An identical file that lost its execute permission is written again to restore it.
 */
export const settleOutputs = Effect.fnUntraced(function* (outputs: Iterable<Output>, preview = false) {
  const pending: Output[] = [];
  const applied: string[] = [];
  const messages: string[] = [];
  for (const output of outputs) {
    const { occupied } = output;
    if (occupied === undefined) {
      pending.push(output);
      continue;
    }
    if (output.secret && preview) {
      applied.push(output.path);
      messages.push(
        `${output.path} already exists. A preview can't compare it with your answer. The real run leaves it alone if it matches, and stops if it doesn't.`,
      );
      continue;
    }
    if (!isAlreadyApplied(output)) return yield* differentContent(output);
    // Rewriting a file records its digest, which a secret file never gets.
    const mode = output.secret ? undefined : missingExecuteMode(output.mode, occupied.mode);
    if (mode === undefined) {
      applied.push(output.path);
      continue;
    }
    pending.push({ ...output, mode, expectedBeforeDigest: occupied.digest, added: [] });
    messages.push(
      `${output.path} is already in place but isn't executable. The template makes it executable.`,
    );
  }
  return { pending, applied, messages };
});
