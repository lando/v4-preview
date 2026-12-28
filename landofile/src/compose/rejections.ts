import { ComposeKeyRejectedError } from "@lando/sdk/errors";
import {
  type ComposeDisposition,
  type ComposeDispositionEntry,
  composeServiceDispositions,
  composeTopLevelDispositions,
  isLandofileOverride,
} from "@lando/sdk/landofile";
import { Effect, Predicate } from "effect";
import { type DispositionTrieNode, compileDispositionTrie, matchDispositionChild } from "./rejection-trie.ts";

/** Object keys and array indexes from the document root; service names may contain any character. */
export type ComposeDocumentPath = ReadonlyArray<string | number>;

export interface ComposeRejectionMatch {
  readonly matrixPath: string;
  readonly documentPath: string;
  readonly path: ComposeDocumentPath;
  readonly service?: string;
  readonly rationale: string;
  readonly remediation: string;
}

export interface ComposeDispositionMatch {
  readonly matrixPath: string;
  readonly documentPath: string;
  readonly path: ComposeDocumentPath;
  readonly service?: string;
  readonly disposition: ComposeDisposition;
  readonly rationale: string;
  readonly remediation?: string;
}

class ComposeRejectionMatrixInvariantError extends Error {
  override readonly name = "ComposeRejectionMatrixInvariantError";

  constructor(matrixPath: string) {
    super(`Rejected Compose disposition ${matrixPath} must include remediation.`);
  }
}

let serviceDispositionTrie: DispositionTrieNode | undefined;
let topLevelDispositionTrie: DispositionTrieNode | undefined;

interface MatchLocation {
  readonly matrixPath: string;
  readonly documentPath: string;
  readonly path: ComposeDocumentPath;
  readonly service?: string;
}

const dispositionMatch = (
  entry: ComposeDispositionEntry,
  location: MatchLocation,
): ComposeDispositionMatch => {
  const match = {
    matrixPath: location.matrixPath,
    documentPath: location.documentPath,
    path: location.path,
    disposition: entry.disposition,
    rationale: entry.rationale,
  };
  switch (entry.disposition) {
    case "normalized":
    case "preserved":
      return location.service === undefined ? match : { ...match, service: location.service };
    case "rejected": {
      if (entry.remediation === undefined) {
        throw new ComposeRejectionMatrixInvariantError(location.matrixPath);
      }
      const rejectedMatch = { ...match, remediation: entry.remediation };
      return location.service === undefined ? rejectedMatch : { ...rejectedMatch, service: location.service };
    }
    default: {
      const exhaustive: never = entry.disposition;
      throw new ComposeRejectionMatrixInvariantError(String(exhaustive));
    }
  }
};

const matchForNode = (
  node: DispositionTrieNode,
  location: Omit<MatchLocation, "matrixPath">,
): ComposeDispositionMatch | undefined => {
  if (node.entry === undefined || node.matrixPath === undefined) return undefined;
  return dispositionMatch(node.entry, { ...location, matrixPath: node.matrixPath });
};

interface WalkContext {
  readonly documentPath: string;
  readonly path: ComposeDocumentPath;
  readonly service?: string;
  readonly matches: ComposeDispositionMatch[];
}

const walkValue = (value: unknown, node: DispositionTrieNode, context: WalkContext): void => {
  // An `!override` replaces the authored value at this same path.
  if (isLandofileOverride(value)) {
    walkValue(value.value, node, context);
    return;
  }
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      walkValue(item, node, {
        ...context,
        documentPath: `${context.documentPath}[${index}]`,
        path: [...context.path, index],
      });
    }
    return;
  }
  if (!Predicate.isObject(value)) return;
  if (node.matrixPath === "build" && ("artifact" in value || "app" in value || "prepare" in value)) return;

  for (const key of Object.keys(value)) {
    const child = matchDispositionChild(node, key);
    if (child === undefined) continue;
    const documentPath = `${context.documentPath}.${key}`;
    const path = [...context.path, key];
    const match = matchForNode(child, {
      documentPath,
      path,
      ...(context.service === undefined ? {} : { service: context.service }),
    });
    if (match !== undefined) {
      context.matches.push(match);
      switch (match.disposition) {
        case "normalized":
        case "preserved":
          break;
        case "rejected":
          continue;
        default: {
          const exhaustive: never = match.disposition;
          throw new ComposeRejectionMatrixInvariantError(String(exhaustive));
        }
      }
    }
    walkValue(value[key], child, { ...context, documentPath, path });
  }
};

const walkServices = (value: unknown, matches: ComposeDispositionMatch[]): void => {
  if (isLandofileOverride(value)) {
    walkServices(value.value, matches);
    return;
  }
  if (!Predicate.isObject(value)) return;
  serviceDispositionTrie ??= compileDispositionTrie(composeServiceDispositions);
  for (const service of Object.keys(value)) {
    walkValue(value[service], serviceDispositionTrie, {
      documentPath: `services.${service}`,
      path: ["services", service],
      service,
      matches,
    });
  }
};

export const analyzeComposeDispositions = (parsed: unknown): ReadonlyArray<ComposeDispositionMatch> => {
  if (!Predicate.isObject(parsed)) return [];
  topLevelDispositionTrie ??= compileDispositionTrie(composeTopLevelDispositions);
  const matches: ComposeDispositionMatch[] = [];
  for (const key of Object.keys(parsed)) {
    const node = matchDispositionChild(topLevelDispositionTrie, key);
    const match = node && matchForNode(node, { documentPath: key, path: [key] });
    if (node === undefined || match === undefined) continue;
    matches.push(match);
    switch (match.disposition) {
      case "normalized":
      case "preserved":
        break;
      case "rejected":
        continue;
      default: {
        const exhaustive: never = match.disposition;
        throw new ComposeRejectionMatrixInvariantError(String(exhaustive));
      }
    }
    if (key === "services") walkServices(parsed[key], matches);
    else walkValue(parsed[key], node, { documentPath: key, path: [key], matches });
  }
  return matches;
};

export const analyzeComposeRejections = (parsed: unknown): ReadonlyArray<ComposeRejectionMatch> => {
  const rejections: ComposeRejectionMatch[] = [];
  for (const match of analyzeComposeDispositions(parsed)) {
    switch (match.disposition) {
      case "normalized":
      case "preserved":
        continue;
      case "rejected": {
        if (match.remediation === undefined) {
          throw new ComposeRejectionMatrixInvariantError(match.matrixPath);
        }
        const rejection = {
          matrixPath: match.matrixPath,
          documentPath: match.documentPath,
          path: match.path,
          rationale: match.rationale,
          remediation: match.remediation,
        };
        rejections.push(match.service === undefined ? rejection : { ...rejection, service: match.service });
        break;
      }
      default: {
        const exhaustive: never = match.disposition;
        throw new ComposeRejectionMatrixInvariantError(String(exhaustive));
      }
    }
  }
  return rejections;
};

export const firstComposeRejection = (parsed: unknown): ComposeRejectionMatch | undefined =>
  analyzeComposeRejections(parsed)[0];

export const composeKeyRejectedError = (args: {
  readonly source: string;
  readonly match: ComposeRejectionMatch;
}): ComposeKeyRejectedError =>
  new ComposeKeyRejectedError({
    message: `Compose key "${args.match.documentPath}" in ${args.source} is not supported by Lando: ${args.match.rationale}`,
    source: args.source,
    ...(args.match.service === undefined ? {} : { service: args.match.service }),
    keyPath: args.match.matrixPath,
    remediation: args.match.remediation,
  });

export const rejectComposeKeys = (
  source: string,
  parsed: unknown,
): Effect.Effect<unknown, ComposeKeyRejectedError> => {
  const match = firstComposeRejection(parsed);
  return match === undefined
    ? Effect.succeed(parsed)
    : Effect.fail(composeKeyRejectedError({ source, match }));
};
