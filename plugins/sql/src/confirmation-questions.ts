import type { BoundDump } from "./command-paths.ts";
import type { SqlTarget } from "./target.ts";

const databaseScope = (target: SqlTarget): string =>
  target.kind === "file" ? `the SQLite database ${target.path} on ${target.name}` : target.name;

export const resetQuestion = (target: SqlTarget) => {
  const scope = databaseScope(target);
  const detail =
    target.kind === "file"
      ? " Recovery covers only this SQLite database; service, configuration, and other databases are preserved. No migrations or seeds will run."
      : "";
  return {
    message: `Reset ${scope}? This deletes all of its data.${detail}`,
    steps: [`Delete all data in ${scope}.`],
  };
};

export const importQuestion = (target: SqlTarget, dump: BoundDump) => {
  const scope = databaseScope(target);
  const stdin = dump.stdio?._tag === "stdin";
  const source = stdin ? "the dump on stdin" : dump.path;
  const from = stdin && target.kind === "server" ? " from stdin" : "";
  return {
    message: `Import${from} into ${scope}? This replaces its data.`,
    steps: [`Replace the data in ${scope} with ${source}.`],
  };
};

export const restoreQuestion = (target: SqlTarget, reference: string | undefined) => {
  const scope = databaseScope(target);
  const source = reference ? `snapshot ${reference}` : "a snapshot";
  return {
    message: `Restore ${scope} from a snapshot? This replaces its data.`,
    steps: [`Replace the data in ${scope} with ${source}.`],
  };
};

export const overwriteQuestion = (path: string) => ({
  message: `Overwrite the existing file ${path} with this export?`,
  steps: [`Overwrite ${path}.`],
});
