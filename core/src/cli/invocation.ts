import {
  type OwnerPolicy,
  type TokenSplit,
  requestsHelp,
  requestsVersion,
  splitCommandTokens,
} from "./command-tokens";
import { normalizeCompiledCommandArgv } from "./compiled-normalize";
import { type LandoFlagMatch, matchLandoFlag } from "./lando-flags";

export interface InvocationHead {
  /** Index of the last command-name token; unused when there is no owner. */
  readonly commandEndIndex: number;
  /** Original indices of the tokens that spell the command name. */
  readonly commandWordIndices: ReadonlyArray<number>;
  /** The normalized command id, when a command name was found. */
  readonly commandId?: string;
  /** Stripped dispatcher tokens encountered before the command region, in original order. */
  readonly headGlobals: ReadonlyArray<string>;
}

const emptyHead = (commandIndex: number, headGlobals: ReadonlyArray<string>): InvocationHead => ({
  commandEndIndex: commandIndex - 1,
  commandWordIndices: [],
  headGlobals,
});

/**
 * Find the command name through interleaved dispatcher flags and normalize
 * multi-word heads. A leading token that is neither a dispatcher flag nor a
 * command word means there is no owner: the dispatcher fails on the first token.
 */
export const resolveInvocationHead = (argv: ReadonlyArray<string>): InvocationHead => {
  const headGlobals: string[] = [];
  let index = 0;
  while (index < argv.length) {
    const token = argv[index];
    if (token === undefined) {
      index += 1;
      continue;
    }
    if (token === "--") return emptyHead(index, headGlobals);
    if (token === "-" || !token.startsWith("-")) break;
    const match = matchLandoFlag(token, argv[index + 1]);
    // An unknown leading flag is not a command, and a leading help or version flag is Lando's to answer.
    if (match === undefined || !isLandoOwned(match)) return emptyHead(argv.length, headGlobals);
    const value = argv[index + 1];
    headGlobals.push(token);
    if (match.consumed === 1 && value !== undefined) headGlobals.push(value);
    index += 1 + match.consumed;
  }
  if (index >= argv.length) return emptyHead(argv.length, headGlobals);

  const words: string[] = [];
  const commandWordIndices: number[] = [];
  const globalEntries: Array<{ readonly index: number; readonly tokens: ReadonlyArray<string> }> = [];
  let cursor = index;
  while (cursor < argv.length) {
    const token = argv[cursor];
    if (token === undefined) {
      cursor += 1;
      continue;
    }
    if (token === "--") break;
    if (token === "-" || !token.startsWith("-")) {
      words.push(token);
      commandWordIndices.push(cursor);
      cursor += 1;
      continue;
    }
    const match = matchLandoFlag(token, argv[cursor + 1]);
    if (match === undefined || !isLandoOwned(match)) break;
    const value = argv[cursor + 1];
    globalEntries.push({
      index: cursor,
      tokens: [token, ...(match.consumed === 1 && value !== undefined ? [value] : [])],
    });
    cursor += 1 + match.consumed;
  }

  // Normalization returns one id followed by the words it did not join.
  const normalized = normalizeCompiledCommandArgv(words);
  const consumedWords = words.length - (normalized.length - 1);
  const commandWordTokens = commandWordIndices.slice(0, consumedWords);
  const lastIndex = commandWordTokens.at(-1) ?? index;
  const commandId = normalized[0] ?? words[0];
  return {
    commandEndIndex: lastIndex,
    commandWordIndices: commandWordTokens,
    ...(commandId === undefined ? {} : { commandId }),
    // Only flags before the resolved command name are the lead's; tokens the
    // words scan skipped past the name belong to the command region.
    headGlobals: [
      ...headGlobals,
      ...globalEntries.filter((entry) => entry.index < lastIndex).flatMap((entry) => entry.tokens),
    ],
  };
};

/** Without a declaration for the owner, a bare `-` anywhere after the command word may be a payload. */
export const possiblePayloadStdout = (argv: ReadonlyArray<string>, head: InvocationHead): boolean =>
  head.commandId !== undefined && argv.slice(head.commandEndIndex + 1).includes("-");

export interface InvocationSplit extends TokenSplit {
  /** The subset of `globals` typed after the command name, for owner-aware errors. */
  readonly globalsAfterName: ReadonlyArray<string>;
}

const isLandoOwned = (match: LandoFlagMatch): boolean =>
  match.flag.role === "selection" || match.flag.role === "reserved";

/**
 * Classify tokens up to and between command words, then delegate the command
 * region to `splitCommandTokens`. A flag's value comes from its original
 * neighbor in argv, not an adjacency created by removing other tokens.
 */
export const splitInvocation = (
  argv: ReadonlyArray<string>,
  head: InvocationHead,
  policy: OwnerPolicy,
): InvocationSplit => {
  const globals: string[] = [];
  const controls: string[] = [];
  const preCommand: string[] = [];
  const commandWords = new Set(head.commandWordIndices);
  let landoReading = true;
  let index = 0;

  while (index < argv.length && index <= head.commandEndIndex) {
    const token = argv[index];
    if (token === undefined) {
      index += 1;
      continue;
    }
    if (commandWords.has(index)) {
      index += 1;
      continue;
    }
    if (!landoReading) {
      preCommand.push(token);
      index += 1;
      continue;
    }
    if (token === "--") {
      landoReading = false;
      preCommand.push(token);
      index += 1;
      continue;
    }
    const next = argv[index + 1];
    const match = matchLandoFlag(token, next);
    if (match !== undefined && isLandoOwned(match)) {
      globals.push(token);
      if (match.consumed === 1 && next !== undefined) globals.push(next);
      index += 1 + match.consumed;
      continue;
    }
    if (match !== undefined) {
      controls.push(token);
      index += 1;
      continue;
    }
    preCommand.push(token);
    index += 1;
  }

  const afterName = splitCommandTokens(argv.slice(index), policy);
  const allControls = [...controls, ...afterName.controls];
  return {
    globals: [...globals, ...afterName.globals],
    controls: allControls,
    help: requestsHelp(allControls),
    version: requestsVersion(allControls),
    command: {
      argv: [...preCommand, ...afterName.command.argv],
      tailStart: preCommand.length + afterName.command.tailStart,
      ...(afterName.command.unknownShortOptions === undefined
        ? {}
        : {
            unknownShortOptions: new Map(
              [...afterName.command.unknownShortOptions].map(([position, option]) => [
                preCommand.length + position,
                option,
              ]),
            ),
          }),
    },
    globalsAfterName: afterName.globals,
  };
};
