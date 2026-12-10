import { SchemaCompatibilityInputError } from "../schema-compatibility-artifacts.ts";

interface CommandRequest {
  readonly command: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

interface CommandOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export const runCommand = async (request: CommandRequest): Promise<CommandOutput> => {
  const child = Bun.spawn({
    cmd: [...request.command],
    cwd: request.cwd,
    env: request.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
};

export const requireSuccess = async (request: CommandRequest, message: string): Promise<CommandOutput> => {
  const output = await runCommand(request);
  if (output.exitCode === 0) return output;
  throw new SchemaCompatibilityInputError(message, output.stderr.trim() || output.stdout.trim());
};
