import { mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { TemplateConflictError } from "@lando/sdk/errors";
import { Effect } from "effect";
import type { ExistingFileReader } from "./existing-file";
import type { Output, checkOutput } from "./files";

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
 * digest is returned so {@link settleOutputs} can compare it with the finished output.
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
      Effect.as(undefined),
      Effect.catchTag("TemplateConflictError", (occupied) =>
        options.mode === "new"
          ? Effect.fail(occupied)
          : options.existingFiles(path).pipe(
              mapFailures(() => occupied),
              Effect.flatMap((existing) =>
                existing === undefined ? Effect.fail(occupied) : Effect.succeed(existing.digest),
              ),
            ),
      ),
    );
export type OutputAdmission = ReturnType<typeof outputAdmission>;

/** Whether the project already holds these exact bytes at this path. */
export const isAlreadyApplied = ({ content, occupiedDigest }: Output): boolean =>
  occupiedDigest !== undefined && sha256Hex(content) === occupiedDigest;

/** Split the finished plan into files to write and paths already in place. Refuse any other existing file. */
export const settleOutputs = Effect.fnUntraced(function* (outputs: Iterable<Output>) {
  const pending: Output[] = [];
  const applied: string[] = [];
  for (const output of outputs) {
    if (isAlreadyApplied(output)) applied.push(output.path);
    else if (output.occupiedDigest !== undefined) return yield* differentContent(output);
    else pending.push(output);
  }
  return { pending, applied };
});
