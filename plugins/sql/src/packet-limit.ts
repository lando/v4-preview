import { DataTransferError } from "@lando/sdk/errors";

/**
 * How a client ends when the server refuses a statement over its `max_allowed_packet`. The server hangs
 * up at once, so most clients see only the lost connection, which a server that stopped also causes.
 */
const LOAD_CUT_OFF = /^ERROR (?:1153 \(08S01\)|2006 \(HY000\)|2013 \(HY000\))(?: at line \d+)?[: ]/u;

/** Names the packet limit when a dump's load ended the way an oversized row ends it. */
export const packetLimitError = (
  service: string,
  failure: DataTransferError,
): DataTransferError | undefined => {
  const lastLine = failure.stderrTail?.trimEnd().split(/\r?\n/u).at(-1) ?? "";
  if (!LOAD_CUT_OFF.test(lastLine)) return undefined;
  return new DataTransferError({
    ...failure,
    message: `The ${service} database closed the connection while loading the dump. It does that for a row larger than its max_allowed_packet. Statements before that point may already have run.`,
    remediation: `Run \`lando app:config:set services.${service}.cnf.max_allowed_packet 1G\` and \`lando restart\`, then load the dump again. If it fails the same way, run \`lando logs -s ${service}\` to see why the database stopped.`,
  });
};
