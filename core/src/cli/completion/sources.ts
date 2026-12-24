import { readColdAppCommandIndex } from "@lando/engine/cache/command-index-cold";
import { disablePluginsFromSources } from "@lando/engine/runtime/cli-options";
import type { ColdConfigSnapshot } from "@lando/paths";
import { readConfigCliGlobals } from "../config-cli-globals";
import { readColdPluginCommands } from "../plugin-command-inputs";
import type { CompletionSources } from "./engine";

export interface CompletionHost {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly coldConfig: ColdConfigSnapshot;
}

/** Lose one unreadable source, not the reply: the command itself reports what is wrong with it. */
const orWithout = <A, B>(read: Promise<A>, without: B): Promise<A | B> => read.catch(() => without);

export const readCompletionSources = async ({
  cwd,
  env,
  coldConfig,
}: CompletionHost): Promise<CompletionSources> => {
  const paths = { env, coldConfig };
  const [globals, index] = await Promise.all([
    orWithout(readConfigCliGlobals(env, coldConfig), undefined),
    orWithout(readColdAppCommandIndex({ cwd, env, paths }), { status: "unproven", appRoot: cwd } as const),
  ]);
  const plugins = await orWithout(
    readColdPluginCommands({
      env,
      paths,
      disable: disablePluginsFromSources(paths),
      ...(index.status === "outside" ? {} : { appRoot: index.appRoot }),
    }),
    [],
  );
  return {
    index,
    plugins,
    ...(globals?.commandAliases === undefined ? {} : { aliasPolicy: globals.commandAliases }),
  };
};
