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

// The Actions jobs API returns bursts of 502s that can outlast a second, so back off further.
const RETRY_DELAYS_MS = [400, 800, 1_600, 3_200];

const isBadGateway = (error: unknown): error is GitHubCliError =>
  // `gh api` uses the bare status for non-JSON errors and appends it to JSON messages.
  error instanceof GitHubCliError && /^gh: (?:HTTP 502|.* \(HTTP 502\))$/m.test(error.stderr);

export async function githubGet(args: readonly string[]): Promise<string> {
  for (const delayMs of [...RETRY_DELAYS_MS, undefined]) {
    try {
      return await gh(args);
    } catch (error) {
      if (!isBadGateway(error)) throw error;
      if (delayMs === undefined) throw new GitHubUnavailableError(error.message);
      await Bun.sleep(delayMs);
    }
  }
  throw new GitHubUnavailableError(`gh ${args.join(" ")} made no attempt`);
}
