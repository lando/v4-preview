import { type LandoFlagSpelling, landoControlRole, matchLandoFlag } from "./lando-flags";

export interface CommandClaim {
  /** Whether the flag takes the adjacent token as its value. */
  readonly takesNext: boolean;
  /** A control spelling reserved as a whole token, not a declared short option. */
  readonly standaloneOnly?: true;
  readonly selectsService?: true;
}

/** How one owner reads the tokens after its command name. */
export interface OwnerPolicy {
  readonly tail: "none" | "command" | "all";
  readonly claims: (token: string, next: string | undefined) => CommandClaim | undefined;
  /** Table spellings the walker gives Lando before asking claims. */
  readonly reservedOutput: ReadonlyArray<LandoFlagSpelling>;
  readonly expandShortOptions?: true;
  readonly positionalService?: true;
}

/** Normalized command lead, followed by the verbatim tail, with Lando's tokens removed. */
export interface CommandTokens {
  readonly argv: ReadonlyArray<string>;
  /** Where the tail starts or `--` ends flag reading; `argv.length` when neither applies. */
  readonly tailStart: number;
  /** Original bundles kept verbatim, indexed by position, with the offending option for diagnostics. */
  readonly unknownShortOptions?: ReadonlyMap<number, string>;
}

export interface TokenSplit {
  readonly globals: ReadonlyArray<string>;
  readonly controls: ReadonlyArray<string>;
  readonly help: boolean;
  readonly version: boolean;
  readonly command: CommandTokens;
}

export const requestsHelp = (controls: ReadonlyArray<string>): boolean =>
  controls.some((control) => landoControlRole(control) === "help");

export const requestsVersion = (controls: ReadonlyArray<string>): boolean =>
  controls.some((control) => landoControlRole(control) === "version");

type Selection = {
  readonly owner: "command" | "control" | "global";
  readonly consumed: 0 | 1;
  readonly selectsService?: true;
};

type ClassifiedOption = Selection & { readonly token: string };

/**
 * Classify the command region using the typed adjacency, never adjacency
 * created by dropping tokens. Standalone callers only read flags they can use.
 */
export const splitCommandTokens = (
  tokens: ReadonlyArray<string>,
  policy: OwnerPolicy,
  lando: "all" | "output" | "none" = "all",
): TokenSplit => {
  if (policy.tail === "all") {
    return {
      globals: [],
      controls: [],
      help: false,
      version: false,
      command: { argv: tokens, tailStart: 0 },
    };
  }

  const reservedOutput = new Set(policy.reservedOutput);
  const classify = (token: string, next: string | undefined, bundled = false): Selection | undefined => {
    const match = matchLandoFlag(token, next);
    const scopedMatch =
      lando === "all" || (lando === "output" && match?.flag.output === true) ? match : undefined;
    if (scopedMatch !== undefined && reservedOutput.has(scopedMatch.flag.spelling)) {
      return { owner: "global", consumed: scopedMatch.consumed };
    }
    const claim = policy.claims(token, next);
    if (claim !== undefined && (!bundled || !claim.standaloneOnly))
      return {
        owner: "command",
        consumed: claim.takesNext ? 1 : 0,
        ...(claim.selectsService === true ? { selectsService: true } : {}),
      };
    if (scopedMatch === undefined)
      return policy.tail === "command" && match !== undefined && !bundled
        ? { owner: "command", consumed: match.consumed }
        : undefined;
    const role = scopedMatch.flag.role;
    if (bundled && (role === "help" || role === "version")) return undefined;
    return {
      owner: role === "help" || role === "version" ? "control" : "global",
      consumed: scopedMatch.consumed,
    };
  };

  const globals: string[] = [];
  const controls: string[] = [];
  const argv: string[] = [];
  const unknownShortOptions = new Map<number, string>();
  let tailFrom: number | undefined;
  let positionalService = policy.positionalService === true;
  // Exec's first word might name the service, but only a prefix of recognized
  // flags followed by a separator proves it. Otherwise replay from that word.
  let serviceLead:
    | { readonly index: number; readonly argv: number; readonly globals: number; readonly controls: number }
    | undefined;

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined) continue;
    if (token === "--") {
      serviceLead = undefined;
      tailFrom = index;
      break;
    }
    if (policy.tail === "command" && (token === "-" || !token.startsWith("-"))) {
      if (serviceLead !== undefined) break;
      if (!positionalService || token === "-") {
        tailFrom = index;
        break;
      }
      serviceLead = { index, argv: argv.length, globals: globals.length, controls: controls.length };
      argv.push(token);
      continue;
    }

    const next = tokens[index + 1];
    const selection = classify(token, next);
    if (
      selection === undefined &&
      policy.expandShortOptions &&
      token.length > 2 &&
      token.startsWith("-") &&
      !token.startsWith("--")
    ) {
      const bundle = classifyShortOptions(token, next, classify);
      if (bundle.kind === "unknown") {
        if (serviceLead !== undefined) break;
        unknownShortOptions.set(argv.length, bundle.option);
        argv.push(token);
        continue;
      }
      if (bundle.options.some((option) => option.selectsService === true)) {
        if (serviceLead !== undefined) break;
        positionalService = false;
      }
      for (const option of bundle.options) {
        const target = option.owner === "global" ? globals : option.owner === "control" ? controls : argv;
        target.push(option.token);
        if (option.consumed === 1 && next !== undefined) {
          target.push(next);
          index += 1;
        }
      }
      continue;
    }

    if (selection === undefined && serviceLead !== undefined) break;
    if (selection?.selectsService === true) {
      if (serviceLead !== undefined) break;
      positionalService = false;
    }
    const target = selection?.owner === "global" ? globals : selection?.owner === "control" ? controls : argv;
    target.push(token);
    if (selection?.consumed === 1 && next !== undefined) {
      target.push(next);
      index += 1;
    }
  }

  if (serviceLead !== undefined) {
    argv.length = serviceLead.argv;
    globals.length = serviceLead.globals;
    controls.length = serviceLead.controls;
    tailFrom = serviceLead.index;
  }
  return {
    globals,
    controls,
    help: requestsHelp(controls),
    version: requestsVersion(controls),
    command: {
      argv: tailFrom === undefined ? argv : [...argv, ...tokens.slice(tailFrom)],
      tailStart: argv.length,
      ...(unknownShortOptions.size === 0 ? {} : { unknownShortOptions }),
    },
  };
};

/** No option in a bundle takes effect unless the entire token is recognized. */
const classifyShortOptions = (
  bundle: string,
  next: string | undefined,
  classify: (token: string, next: string | undefined, bundled: boolean) => Selection | undefined,
):
  | { readonly kind: "options"; readonly options: ReadonlyArray<ClassifiedOption> }
  | { readonly kind: "unknown"; readonly option: string } => {
  const options: ClassifiedOption[] = [];
  for (let index = 1; index < bundle.length; index += 1) {
    const spelling = `-${bundle[index]}`;
    const suffix = bundle.slice(index + 1);
    // `=` explicitly attaches a value, even to a boolean (validation rejects it).
    const selection = classify(
      suffix.startsWith("=") ? spelling + suffix : spelling,
      suffix === "" ? next : undefined,
      true,
    );
    if (selection === undefined) return { kind: "unknown", option: spelling };
    if (suffix.startsWith("=") || (suffix !== "" && selection.consumed === 1)) {
      options.push({
        ...selection,
        token: suffix.startsWith("=") ? spelling + suffix : `${spelling}=${suffix}`,
        consumed: 0,
      });
      break;
    }
    options.push({ ...selection, token: spelling });
  }
  return { kind: "options", options };
};
