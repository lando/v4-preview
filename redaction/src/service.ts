import {
  type CreateRedactorOptions,
  REDACTED,
  type RedactionMatch,
  type RedactionProfile,
  type Redactor,
  type TieredRedactionValues,
  type TranscriptRedactionEnv,
  createPayloadRedactor,
  createRedactor,
  isUsableExactRedactionValue,
} from "@lando/sdk/secrets";
import { Context, Effect, Inspectable, Layer, Redactable } from "effect";

import { LONGEST_MATCHED_VALUE, cutLongValues, expandRedactionValues } from "./exact-values.ts";
import { collectHostSecretEnvValues, collectSecretEnvValues } from "./heuristic-values.ts";

export {
  collectHostSecretEnvValues,
  collectSecretEnvValues,
  collectSecretStructuralValues,
} from "./heuristic-values.ts";

export interface RedactionForProfileOptions {
  readonly redactionTokens?: Iterable<string> | undefined;
  readonly wholeTokenValues?: Iterable<string> | undefined;
  /** Already byte-redacted framed bodies only; metadata still needs full matching. */
  readonly excludeWholeTokenValues?: boolean;
  /** Exact values masked like resolved secrets; an unusable one suppresses any text that contains it. */
  readonly authoritativeTokens?: Iterable<string> | undefined;
  /** The inherited host shell. A secret-looking name is a guess, so weak values such as `root` are ignored. */
  readonly hostEnv?: Readonly<Record<string, string | undefined>> | undefined;
  /** Variables declared to Lando (service, tooling, or caller env): every secret-named value is masked. */
  readonly declaredEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly proxyUrls?: Iterable<string | undefined> | undefined;
  readonly transcriptEnv?: TranscriptRedactionEnv | undefined;
}

export interface RedactionServiceShape {
  readonly registerValues: (
    values: ReadonlyArray<string>,
    options?: { readonly match?: RedactionMatch },
  ) => Effect.Effect<void>;
  /** Read this runtime's registrations live without performing secret lookups. */
  readonly payloadValues: (
    options?: RedactionForProfileOptions,
  ) => Effect.Effect<() => TieredRedactionValues>;
  readonly forProfile: (
    profile: RedactionProfile,
    options?: RedactionForProfileOptions,
  ) => Effect.Effect<Redactor, never>;
}

export class RedactionService extends Context.Service<RedactionService, RedactionServiceShape>()(
  "@lando/redaction/RedactionService",
) {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const parent = yield* Effect.serviceOption(RedactionService);
      if (parent._tag === "Some") return parent.value;
      const owner = yield* Effect.acquireRelease(
        Effect.sync(() => makeRedactionOwner()),
        (owner) => Effect.sync(owner.dispose),
      );
      return owner.service;
    }),
  );
}

/** Exact-match secrets deliberately expose bytes only through iteration. */
export class RedactionValues extends Inspectable.Class implements Redactable.Redactable, Iterable<string> {
  readonly #values: Set<string>;

  constructor(values: Iterable<string> = []) {
    super();
    this.#values = new Set(values);
  }

  [Symbol.iterator](): Iterator<string> {
    return this.#values.values();
  }

  [Redactable.symbolRedactable](): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  add(value: string): void {
    this.#values.add(value);
  }

  has(value: string): boolean {
    return this.#values.has(value);
  }

  get size(): number {
    return this.#values.size;
  }

  clear(): void {
    this.#values.clear();
  }
}

/** Extract only authored URL userinfo; malformed escapes retain their encoded exact value. */
export const collectUrlCredentialValues = (urls: Iterable<string | undefined> | undefined): string[] => {
  const values: string[] = [];
  for (const url of urls ?? []) {
    if (url === undefined) continue;
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch (error) {
      if (error instanceof TypeError) continue;
      throw error;
    }
    for (const component of [parsed.password, parsed.username]) {
      if (component.length === 0) continue;
      values.push(component);
      try {
        const decoded = decodeURIComponent(component);
        if (decoded.length > 0) values.push(decoded);
      } catch (error) {
        if (!(error instanceof URIError)) throw error;
      }
    }
  }
  return values;
};

/**
 * {@link collectUrlCredentialValues} for proxy settings, which may leave out the scheme. On its own
 * `user:pass@host` parses as a URL whose scheme is `user:`, with no userinfo.
 */
export const collectProxyCredentialValues = (urls: Iterable<string | undefined> | undefined): string[] =>
  collectUrlCredentialValues(
    [...(urls ?? [])].map((url) => (url === undefined || url.includes("://") ? url : `http://${url}`)),
  );

const collectOptionValues = (options: RedactionForProfileOptions | undefined): string[] => [
  ...collectHostSecretEnvValues(options?.hostEnv),
  ...collectSecretEnvValues(options?.declaredEnv),
  ...collectProxyCredentialValues(options?.proxyUrls),
  ...(options?.redactionTokens ?? []),
];

/**
 * Substring registrations and authoritative tokens are authoritative: an
 * unusable one suppresses any string that contains it. Heuristic sources drop public defaults
 * when they are collected, never here.
 */
const makeRedactorOptions = (
  secretValues: TieredRedactionValues,
  options: RedactionForProfileOptions | undefined,
): CreateRedactorOptions => {
  const authoritativeValues = [...secretValues.substring, ...(options?.authoritativeTokens ?? [])];
  const values = expandRedactionValues([...collectOptionValues(options), ...authoritativeValues]);
  const substring = new Set(values);
  return {
    values: cutLongValues(values),
    wholeTokenValues: options?.excludeWholeTokenValues
      ? []
      : expandRedactionValues(
          [...secretValues.wholeToken, ...(options?.wholeTokenValues ?? [])],
          "whole-token",
        ).filter((value) => !substring.has(value)),
    // The pieces of a long usable value are in `values`.
    authoritativeValues: authoritativeValues.filter(
      (value) => value.length <= LONGEST_MATCHED_VALUE || !isUsableExactRedactionValue(value),
    ),
    ...(options?.transcriptEnv === undefined ? {} : { env: options.transcriptEnv }),
  };
};

/** Key the profile and every value so cache hits cannot inherit another caller's secrets. */
type CompiledRedactors = Map<string, Redactor>;

const COMPILED_REDACTOR_LIMIT = 32;

const compileRedactor = (
  cache: CompiledRedactors,
  profile: RedactionProfile,
  options: CreateRedactorOptions,
): Redactor => {
  // Transcript environment roots are not part of the value key.
  if (options.env !== undefined) return createRedactor(profile, options);
  const key = JSON.stringify([
    profile,
    [...(options.values ?? [])],
    [...(options.wholeTokenValues ?? [])],
    [...(options.authoritativeValues ?? [])],
  ]);
  const cached = cache.get(key);
  if (cached !== undefined) {
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }
  const compiled = createRedactor(profile, options);
  cache.set(key, compiled);
  if (cache.size > COMPILED_REDACTOR_LIMIT) {
    const oldest = cache.keys().next();
    if (oldest.done !== true) cache.delete(oldest.value);
  }
  return compiled;
};

/** Standalone redactors hold only caller-supplied values, so they share one cache. */
const standaloneCompiled: CompiledRedactors = new Map();

const makeRegisteredRedactor = (
  profile: RedactionProfile,
  registry: TieredRedactionValues & { readonly generation: () => number },
  options: RedactionForProfileOptions | undefined,
  cache: CompiledRedactors,
): Redactor & Redactable.Redactable & Inspectable.Inspectable => {
  // Compile on first use: many redactors are built for error paths that never run.
  let generation = -1;
  let redactor: Redactor | undefined;
  const current = (): Redactor => {
    if (redactor === undefined || generation !== registry.generation()) {
      generation = registry.generation();
      redactor = compileRedactor(cache, profile, makeRedactorOptions(registry, options));
    }
    return redactor;
  };
  return {
    [Redactable.symbolRedactable]: () => REDACTED,
    [Inspectable.NodeInspectSymbol]: () => REDACTED,
    toJSON: () => REDACTED,
    toString: () => REDACTED,
    redactString: (value) => current().redactString(value),
    ...(profile === "secrets"
      ? {
          redactKnown: (value: string) => {
            const compiled = current();
            return compiled.redactKnown?.(value) ?? compiled.redactString(value);
          },
          redactKnownBounded: (value: string, maxBytes: number) =>
            current().redactKnownBounded?.(value, maxBytes),
        }
      : {}),
    redactPrefix: (value, onLineMerge) => current().redactPrefix(value, onLineMerge),
    redactStringBounded: (value, maxBytes) => current().redactStringBounded?.(value, maxBytes),
    redactValue: (value) => current().redactValue(value),
  };
};

/**
 * Fail-safe redactor for callers where `RedactionService` may be absent but a
 * payload must never be retained raw. Applies the same profile pattern classes
 * and explicit option-derived exact values as the service path. No runtime
 * registrations or lookup authority are inherited.
 */
export const createStandaloneRedactor = (
  profile: RedactionProfile,
  options?: RedactionForProfileOptions,
): Redactor & Redactable.Redactable & Inspectable.Inspectable =>
  makeRegisteredRedactor(
    profile,
    { substring: [], wholeToken: [], generation: () => 0 },
    options,
    standaloneCompiled,
  );

export const createPayloadValues = (
  secretValues: Iterable<string> | TieredRedactionValues,
  options?: RedactionForProfileOptions,
): (() => TieredRedactionValues) => {
  const tiers = "substring" in secretValues ? secretValues : { substring: secretValues, wholeToken: [] };
  const compiled = makeRedactorOptions(tiers, options);
  const substring = [...(compiled.values ?? []), ...(compiled.authoritativeValues ?? [])].filter(
    (value) => value.length > 0,
  );
  const values = {
    substring: new RedactionValues(substring),
    wholeToken: new RedactionValues(compiled.wholeTokenValues),
  };
  return () => values;
};

/** Mask whole text by value only, leaving what merely looks like a secret readable. */
export const redactKnownValues = (values: () => TieredRedactionValues, text: string): string => {
  const redactor = createPayloadRedactor(values);
  return new TextDecoder().decode(
    Buffer.concat([redactor.write(new TextEncoder().encode(text)), redactor.flush()]),
  );
};

/** Explicit host owner; dispose only after all output and producer finalizers drain. */
export const makeRedactionOwner = () => {
  const values = new RedactionValues();
  const wholeToken = new RedactionValues();
  let generation = 0;
  const registry = { substring: values, wholeToken, generation: () => generation };
  const compiled: CompiledRedactors = new Map();
  const service: RedactionServiceShape = {
    registerValues: (incoming, options) =>
      Effect.sync(() => {
        const target = options?.match === "whole-token" ? wholeToken : values;
        for (const value of incoming) {
          if (value.length === 0 || target.has(value) || (target === wholeToken && values.has(value)))
            continue;
          target.add(value);
          generation += 1;
        }
      }),
    payloadValues: (options) =>
      Effect.sync(() => {
        let previous = -1;
        let supplier = createPayloadValues([], options);
        return () => {
          if (previous !== generation) {
            supplier = createPayloadValues(registry, options);
            previous = generation;
          }
          return supplier();
        };
      }),
    forProfile: (profile, options) =>
      Effect.sync(() => makeRegisteredRedactor(profile, registry, options, compiled)),
  };
  return {
    service,
    dispose: () => {
      values.clear();
      wholeToken.clear();
      compiled.clear();
      generation += 1;
    },
  };
};

/** Independent unscoped service for explicit hosts and fixtures. */
export const makeRedactionService = (): RedactionServiceShape => makeRedactionOwner().service;
