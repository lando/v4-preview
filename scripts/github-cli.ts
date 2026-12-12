import { GitHubUnavailableError } from "./ci-timing-source.ts";

export class GitHubCliError extends Error {
  override readonly name = "GitHubCliError";
  constructor(
    readonly operation: string,
    readonly exitCode: number,
    readonly stderr: string,
  ) {
    super(`gh ${operation} failed (${exitCode}): ${stderr.trim()}`);
  }
}

export async function gh(
  args: readonly string[],
  { input, timeoutMs = 45_000 }: { readonly input?: string; readonly timeoutMs?: number } = {},
): Promise<string> {
  const child = Bun.spawn(["gh", ...args], {
    stdin: input === undefined ? "ignore" : new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
  });
  const [output, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new GitHubCliError(args.join(" "), code, error);
  return output;
}

/** `gh api` prints the bare status for non-JSON errors and appends it to JSON messages. */
export const isHttpStatus = (error: unknown, statuses: readonly number[]): error is GitHubCliError =>
  error instanceof GitHubCliError &&
  new RegExp(`^gh: (?:HTTP (?:${statuses.join("|")})|.* \\(HTTP (?:${statuses.join("|")})\\))$`, "m").test(
    error.stderr,
  );

// The Actions jobs API returns bursts of 502s that can outlast a second, so back off further.
const RETRY_DELAYS_MS = [400, 800, 1_600, 3_200];

export async function githubGet(args: readonly string[], timeoutMs?: number): Promise<string> {
  for (const delayMs of [...RETRY_DELAYS_MS, undefined]) {
    try {
      return await gh(args, timeoutMs === undefined ? {} : { timeoutMs });
    } catch (error) {
      if (!isHttpStatus(error, [502])) throw error;
      if (delayMs === undefined) throw new GitHubUnavailableError(error.message);
      await Bun.sleep(delayMs);
    }
  }
  throw new GitHubUnavailableError(`gh ${args.join(" ")} made no attempt`);
}
