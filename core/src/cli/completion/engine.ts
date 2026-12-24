import type { AppCommandIndexPayload } from "@lando/engine/cache/command-index";
import type { CommandAliasPolicy } from "@lando/engine/commands/alias-policy";
import { type CommandCatalog, buildCommandCatalog, commandView } from "../command-catalog";
import { configKeyCandidates } from "../config-key-candidates";
import { landoFlagsForPolicy, resolveInvocationHead } from "../invocation-parse";
import { LANDO_FLAGS, type LandoFlagEntry, matchLandoFlag } from "../lando-flags";
import type { ColdPluginCommand } from "../plugin-command-inputs";
import { RESULT_FORMATS } from "../spec/format-capabilities";
import { CURSOR_OPTION, CURSOR_WORD, type CursorSlot, locateCursor } from "./cursor";
import { commandNameCandidates, helpTargetCandidates, nextNameWordCandidates } from "./names";
import type { CompletionCandidate, CompletionReply, CompletionRequest } from "./protocol";
import {
  type CompletionFlag,
  type CompletionInput,
  type CompletionTarget,
  HELP_TARGET,
  completionTarget,
} from "./target";
import { landoFlagValues, plainCandidates } from "./values";

/** The current app's indexed commands, or why none can be listed. */
type CompletionIndex =
  | {
      readonly status: "fresh";
      readonly payload: Pick<AppCommandIndexPayload, "services" | "entries" | "aliasPolicy">;
    }
  | { readonly status: "unproven"; readonly aliasPolicy?: AppCommandIndexPayload["aliasPolicy"] }
  | { readonly status: "outside" };

/** What completion knows about this host and directory. A source that could not be read is empty. */
export interface CompletionSources {
  /** The global `commandAliases`; the app's own come with its index. */
  readonly aliasPolicy?: CommandAliasPolicy;
  readonly plugins: readonly ColdPluginCommand[];
  readonly index: CompletionIndex;
}

const NOTHING: CompletionReply = { fallback: "none", candidates: [] };
const FILES: CompletionReply = { fallback: "files", candidates: [] };
const only = (candidates: readonly CompletionCandidate[]): CompletionReply => ({
  fallback: "none",
  candidates,
});

const CONFIG_KEY_SUBCOMMANDS: ReadonlySet<string> = new Set(["get", "set", "unset", "describe"]);

interface ValueContext {
  readonly target: CompletionTarget;
  readonly services: readonly string[];
  /** The positionals typed before the cursor. */
  readonly positionals: readonly string[];
  readonly current: string;
}

const inputValues = (input: CompletionInput, context: ValueContext): CompletionReply => {
  const { target, services, positionals, current } = context;
  if (input.sensitive || input.integer) return NOTHING;
  if (input.options !== undefined) return only(plainCandidates(input.options));
  if (input.name === "service") return only(target.usesAppServices ? plainCandidates(services) : []);
  if (target.config === undefined || (input.name !== "key" && input.name !== "path")) return FILES;
  const takesSubcommand = target.args[0]?.name === "subcommand";
  if (input.name === "key" && takesSubcommand && !CONFIG_KEY_SUBCOMMANDS.has(positionals[0] ?? ""))
    return NOTHING;
  return only(configKeyCandidates(target.config, current, target.config === "app" ? services : []));
};

const flagNamed = (flags: readonly CompletionFlag[], spelling: string): CompletionFlag | undefined =>
  flags.find(
    (flag) =>
      spelling === `--${flag.name}` ||
      (flag.short !== undefined && spelling === `-${flag.short}`) ||
      flag.aliases.some((alias) => spelling === `--${alias}`),
  );

const flagValues = (token: string, context: ValueContext): CompletionReply => {
  const flag = flagNamed(context.target.flags, token.split("=", 1)[0] ?? token);
  return flag === undefined || flag.boolean ? NOTHING : inputValues(flag, context);
};

/** Complete the value of `--flag=value`, as whole words. */
const attachedValues = (context: ValueContext): CompletionReply => {
  const { target, current } = context;
  const split = current.indexOf("=") + 1;
  const spelling = current.slice(0, split - 1);
  const lando = matchLandoFlag(current, undefined)?.flag.spelling;
  const isLandos =
    lando !== undefined &&
    (target.policy.reservedOutput.includes(lando) || target.policy.claims(spelling, undefined) === undefined);
  const reply = isLandos
    ? only(landoFlagValues(lando, target.formats))
    : flagValues(spelling, { ...context, current: current.slice(split) });
  return {
    ...reply,
    candidates: reply.candidates.map((candidate) => ({
      ...candidate,
      value: `${current.slice(0, split)}${candidate.value}`,
    })),
  };
};

const landoFlagCandidates = (
  accepts: (flag: LandoFlagEntry) => boolean,
  used: ReadonlySet<string>,
): readonly CompletionCandidate[] => {
  const flags: readonly LandoFlagEntry[] = LANDO_FLAGS;
  return flags
    .filter((flag) => flag.role !== "reserved" && accepts(flag) && !used.has(flag.spelling))
    .map((flag) => ({ value: flag.spelling, description: flag.summary }));
};

/** A short flag is offered only once its letter is typed; `-` alone lists the long names. */
const withoutUntypedShorts = (
  candidates: readonly CompletionCandidate[],
  current: string,
): readonly CompletionCandidate[] =>
  candidates.filter(({ value }) => value.startsWith("--") || value === current);

const flagCandidates = (
  target: CompletionTarget,
  used: ReadonlySet<string>,
  current: string,
): readonly CompletionCandidate[] => {
  const isUsed = (flag: CompletionFlag) => [...used].some((token) => flagNamed([flag], token) !== undefined);
  const own = target.flags
    .filter((flag) => flag.multiple || !isUsed(flag))
    .flatMap((flag) => {
      const details = flag.description === undefined ? {} : { description: flag.description };
      return [
        { value: `--${flag.name}${flag.attached ? "=" : ""}`, ...details },
        ...(flag.short === undefined ? [] : [{ value: `-${flag.short}`, ...details }]),
      ];
    });
  const { commandOwned } = landoFlagsForPolicy(target.policy);
  const claimed = new Set(own.map(({ value }) => value));
  const lando = landoFlagCandidates(
    (flag) =>
      flag.role !== "version" &&
      !claimed.has(flag.spelling) &&
      // `help` claims its own help spellings, but they still mean help.
      (!commandOwned.includes(flag.spelling) || (target === HELP_TARGET && flag.role === "help")) &&
      (target.landoFlags === "all" || flag.output === true || flag.role === "help"),
    used,
  );
  return withoutUntypedShorts([...own, ...lando], current);
};

const positionalValues = (context: ValueContext): CompletionReply => {
  const { target, positionals } = context;
  const last = target.args.at(-1);
  const arg = target.args[positionals.length] ?? (last?.multiple === true ? last : undefined);
  if (arg !== undefined) return inputValues(arg, context);
  return target.acceptsMore ? FILES : NOTHING;
};

const slotReply = (slot: CursorSlot, context: Omit<ValueContext, "positionals">): CompletionReply => {
  const { target, services, current } = context;
  switch (slot.kind) {
    case "option":
      return current.includes("=")
        ? attachedValues({ ...context, positionals: [] })
        : only(flagCandidates(target, slot.used, current));
    case "lando-value":
      return only(landoFlagValues(slot.flag, target.formats));
    case "flag-value":
      return flagValues(slot.token, { ...context, positionals: [] });
    case "positional":
      return positionalValues({ ...context, positionals: slot.before });
    case "tail":
      return slot.first ? { ...FILES, candidates: plainCandidates(services) } : FILES;
    default:
      return slot satisfies never;
  }
};

/** Complete the word before any command name: Lando's leading flags, their values, or a command. */
const leadingReply = (
  before: readonly string[],
  current: string,
  catalog: CommandCatalog,
): CompletionReply | undefined => {
  const isOption = current.startsWith("-");
  const head = resolveInvocationHead([...before, isOption ? CURSOR_OPTION : CURSOR_WORD]);
  if (head.commandId === CURSOR_WORD) return only(commandNameCandidates(catalog, current));
  if (head.commandId !== undefined) return undefined;
  if (!isOption) {
    const [flag, value] = head.headGlobals.slice(-2);
    const spelling = value === CURSOR_WORD ? matchLandoFlag(flag ?? "", value)?.flag.spelling : undefined;
    return spelling === undefined ? NOTHING : only(landoFlagValues(spelling, RESULT_FORMATS));
  }
  // Only words Lando owned lead up to the cursor when every one of them was read as its flag.
  if (head.headGlobals.length !== before.length) return NOTHING;
  if (!current.includes("="))
    return only(
      withoutUntypedShorts(
        landoFlagCandidates(() => true, new Set(before.map((word) => word.split("=", 1)[0] ?? word))),
        current,
      ),
    );
  const spelling = matchLandoFlag(current, undefined)?.flag.spelling;
  if (spelling === undefined) return NOTHING;
  return only(
    landoFlagValues(spelling, RESULT_FORMATS).map((candidate) => ({
      ...candidate,
      value: `${spelling}=${candidate.value}`,
    })),
  );
};

const commandReply = async (
  { before, current }: CompletionRequest,
  sources: CompletionSources,
  catalog: CommandCatalog,
): Promise<CompletionReply> => {
  const isOption = current.startsWith("-");
  const argv = [...before, isOption ? CURSOR_OPTION : CURSOR_WORD];
  const head = resolveInvocationHead(argv);
  const token = head.commandId ?? "";
  const region = argv.slice(head.commandEndIndex + 1);
  const ownership = catalog.namespace.lookup(token);
  if (ownership.kind === "reserved" && ownership.reason === "help") {
    const slot = locateCursor(region, HELP_TARGET.policy, []);
    if (slot.kind === "positional")
      return slot.before.length === 0 ? only(helpTargetCandidates(catalog, current)) : NOTHING;
    return slotReply(slot, { target: HELP_TARGET, services: [], current });
  }

  const words = isOption ? [] : nextNameWordCandidates(catalog, before, current);
  const entry = catalog.resolve(token);
  // An index that cannot be proven current hides the app's tasks, so an unknown name may be one.
  if (entry === undefined)
    return words.length === 0 && sources.index.status === "unproven" ? FILES : only(words);
  const target = await completionTarget(entry, async (id) =>
    sources.plugins.find((plugin) => plugin.id === id)?.inputs(),
  );
  if (target === undefined) return only(words);
  const services =
    target.usesAppServices && sources.index.status === "fresh" ? sources.index.payload.services : [];
  const reply = slotReply(locateCursor(region, target.policy, services), { target, services, current });
  return { ...reply, candidates: [...words, ...reply.candidates] };
};

/** Complete one word. Every candidate starts with the current word and appears once. */
export const completeWord = async (
  request: CompletionRequest,
  sources: CompletionSources,
): Promise<CompletionReply> => {
  const { index } = sources;
  const app =
    index.status === "fresh"
      ? index.payload
      : {
          entries: [],
          ...(index.status === "unproven" && index.aliasPolicy ? { aliasPolicy: index.aliasPolicy } : {}),
        };
  const catalog = buildCommandCatalog(sources.plugins, commandView(app, sources.aliasPolicy));
  const reply =
    leadingReply(request.before, request.current, catalog) ?? (await commandReply(request, sources, catalog));
  const seen = new Set<string>();
  return {
    ...reply,
    candidates: reply.candidates.filter(({ value }) => {
      if (!value.startsWith(request.current) || seen.has(value)) return false;
      seen.add(value);
      return true;
    }),
  };
};
