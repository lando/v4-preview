import { expect } from "bun:test";

/** The start of the launcher that checks authored server settings before a first start. */
export const CHECKED_POSTGRES_LAUNCHER: readonly string[] = [
  "sh",
  "-c",
  expect.stringMatching(/ -C data_directory [\s\S]*exec docker-entrypoint\.sh postgres "\$@"$/u),
  "lando-postgres",
];
