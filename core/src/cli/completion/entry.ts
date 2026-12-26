import { completeWord } from "./engine";
import { encodeCompletionReply, parseCompletionRequest } from "./protocol";
import { type CompletionHost, readCompletionSources } from "./sources";

type CompletionOutcome =
  | { readonly exitCode: 0; readonly stdout: string }
  | { readonly exitCode: 1; readonly stderr: string };

/** Answer one `lando __internal:complete` call. The words are data: none is read as Lando's own flag. */
export const answerCompletion = async (
  argv: readonly string[],
  host: CompletionHost,
): Promise<CompletionOutcome> => {
  const parsed = parseCompletionRequest(argv);
  if (parsed.kind === "invalid") return { exitCode: 1, stderr: parsed.message };
  const reply = await completeWord(parsed.request, await readCompletionSources(host));
  return { exitCode: 0, stdout: encodeCompletionReply(reply) };
};
