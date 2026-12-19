import { Effect } from "effect";
import { expandBoundEnvironment } from "../_support/expand-bound-command.ts";

export const recordingEngine = (
  executed: string[],
  failure?: string,
  afterStep?: (name: string) => void,
) => ({
  id: "recording",
  run: (invocation: {
    readonly commands: ReadonlyArray<ReadonlyArray<string>>;
    readonly tool: string;
    readonly service?: string;
    readonly env?: Readonly<Record<string, unknown>>;
  }) =>
    Effect.sync(() => {
      const command = invocation.commands[0]?.[2]?.replace(/ "[$]@"$/u, "") ?? invocation.tool;
      const name = expandBoundEnvironment(command, invocation.env);
      executed.push(name);
      afterStep?.(name);
      return {
        tool: invocation.tool,
        service: invocation.service ?? ":lando",
        exitCode: failure !== undefined && name === `'${failure}'` ? 7 : 0,
        stdout: "",
        stderr: "",
      };
    }),
});
