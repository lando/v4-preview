import { Stream } from "effect";
import { LANDO_DB_ENV_KEYS } from "../database-creds/index.ts";
import type { ServicePlan } from "../schema/index.ts";
import type { CommandSpec, ExecChunk, ExecTarget } from "../services/index.ts";
import { utf8 } from "./_shared.ts";

export interface TestVolumeDatabase {
  readonly database: ServicePlan["connection"];
  readonly initialEnvironment: Readonly<Record<string, string>> | undefined;
}

/**
 * Answers the stock-database login probe reader-path guides use: the bound container with the
 * volume's initial credentials. Undefined when the command is not that probe.
 */
export const testVolumeDatabaseProbe = (
  target: ExecTarget,
  containerId: string,
  command: CommandSpec,
  volumes: Iterable<TestVolumeDatabase>,
): Stream.Stream<ExecChunk> | undefined => {
  if (
    target.expectedContainerId === undefined ||
    command.command[0] !== "sh" ||
    command.command[1] !== "-ec" ||
    command.command[2]?.endsWith("\nprintf 'lando-matched\\n'") !== true
  )
    return undefined;
  const { env } = command;
  const matched =
    target.expectedContainerId === containerId &&
    env !== undefined &&
    [...volumes].some(({ database, initialEnvironment }) => {
      return (
        database !== undefined &&
        initialEnvironment?.[LANDO_DB_ENV_KEYS.password] !== undefined &&
        env.FAMILY === database.family &&
        env.PORT === String(database.port) &&
        env.USER_NAME === initialEnvironment[LANDO_DB_ENV_KEYS.user] &&
        env.DATABASE === initialEnvironment[LANDO_DB_ENV_KEYS.database] &&
        env.PASSWORD === initialEnvironment[LANDO_DB_ENV_KEYS.password] &&
        env.ROOT_PASSWORD === (initialEnvironment[LANDO_DB_ENV_KEYS.rootPassword] ?? "") &&
        (database.family === "postgres" ? env.ADMIN_PASSWORD === "" : Boolean(env.ADMIN_PASSWORD))
      );
    });
  return matched
    ? Stream.make({ kind: "stdout", chunk: utf8("lando-matched\n") }, { exitCode: 0 })
    : Stream.make({ exitCode: 1 });
};
