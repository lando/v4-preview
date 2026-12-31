/**
 * `registry` recipe source resolver.
 *
 * Resolves a recipe id through the Lando recipe registry, then delegates the
 * resulting git or tarball resolution through SourceSession.
 */

import { httpJsonFetch } from "@lando/engine/services/json-fetch";
import { formatRetryAfterWait, retryAfterRemediation } from "@lando/http-client/downloader-retry-after";
import { RecipeSourceError, causeMessage } from "@lando/sdk/errors";
import type {
  LandoCommandWarning,
  RecipeRegistryResponse as RecipeRegistryResponseType,
} from "@lando/sdk/schema";
import { RecipeRegistryResponse } from "@lando/sdk/schema";
import { type SourceSession, displaySource } from "@lando/source-acquisition";
import { Schema } from "effect";
import { resolveGitRecipeSource } from "./git-source";
import type { ResolvedRecipe } from "./source";
import { resolveTarballRecipeSource } from "./tarball-source";

export const DEFAULT_RECIPE_REGISTRY_URL = "https://registry.lando.dev/recipes/";

export interface RecipeRegistryClient {
  readonly fetchResolution: (id: string) => Promise<RecipeRegistryResponseType | undefined>;
}

export interface ResolveRegistryRecipeSourceOptions {
  readonly id: string;
  readonly registryUrl?: string;
  readonly sources: SourceSession;
  /** Aborts in-flight acquisition when the caller is cancelled. */
  readonly signal?: AbortSignal;
  readonly registryClient?: RecipeRegistryClient;
  readonly path?: string;
  readonly onWarn?: (warning: LandoCommandWarning) => void | Promise<void>;
}

const sourceError = (input: {
  readonly message: string;
  readonly source: string;
  readonly kind: "missing-id" | "recipe-not-found" | "registry-invalid" | "registry-failed";
  readonly remediation: string;
  readonly retryAfterMs?: number;
}): RecipeSourceError =>
  new RecipeSourceError({
    ...input,
    message: displaySource(input.message),
    source: displaySource(input.source),
    remediation: displaySource(input.remediation),
  });

class RegistryDecodeError extends Error {
  constructor(cause: unknown) {
    super(causeMessage(cause));
    this.name = "RegistryDecodeError";
  }
}

class RegistryHttpError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | undefined;
  constructor(status: number, retryAfterMs?: number) {
    super(
      retryAfterMs !== undefined && retryAfterMs > 0
        ? `HTTP ${status} (origin asked Lando to wait ${formatRetryAfterWait(retryAfterMs)})`
        : `HTTP ${status}`,
    );
    this.name = "RegistryHttpError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

const decodeRegistryResponse = (payload: unknown): RecipeRegistryResponseType =>
  Schema.decodeUnknownSync(RecipeRegistryResponse)(payload);

export const defaultRecipeRegistryClient = (
  registryUrl: string,
  fetchJson: typeof httpJsonFetch = httpJsonFetch,
): RecipeRegistryClient => ({
  fetchResolution: async (id) => {
    const base = registryUrl.replace(/\/+$/u, "");
    const response = await fetchJson(`${base}/${encodeURIComponent(id)}`, {
      headers: [{ name: "accept", value: "application/json" }],
      redirect: "follow",
      timeoutMs: 15000,
    });
    if (response.status === 404) return undefined;
    if (response.status < 200 || response.status >= 300) {
      throw new RegistryHttpError(response.status, response.retryAfterMs);
    }
    try {
      return decodeRegistryResponse(JSON.parse(new TextDecoder().decode(response.bytes)));
    } catch (cause) {
      throw new RegistryDecodeError(cause);
    }
  },
});

export const resolveRegistryRecipeSource = async (
  options: ResolveRegistryRecipeSourceOptions,
): Promise<ResolvedRecipe> => {
  const id = options.id.trim();
  if (id === "") {
    throw sourceError({
      message: "Registry recipe id is required.",
      source: options.id,
      kind: "missing-id",
      remediation: "Pass a non-empty registry recipe id, e.g. registry:drupal-10.",
    });
  }

  const registryUrl = options.registryUrl ?? DEFAULT_RECIPE_REGISTRY_URL;
  const client = options.registryClient ?? defaultRecipeRegistryClient(registryUrl);

  let response: RecipeRegistryResponseType | undefined;
  try {
    response = await client.fetchResolution(id);
  } catch (cause) {
    if (cause instanceof RegistryDecodeError) {
      throw sourceError({
        message: `Registry response for recipe id "${id}" from ${registryUrl} was invalid: ${causeMessage(cause)}`,
        source: id,
        kind: "registry-invalid",
        remediation: "Report the registry response and retry with a valid recipe id.",
      });
    }
    if (cause instanceof RegistryHttpError) {
      throw sourceError({
        message: `Could not fetch registry recipe id "${id}" from ${registryUrl}: ${cause.message}`,
        source: id,
        kind: "registry-failed",
        remediation:
          cause.retryAfterMs !== undefined && cause.retryAfterMs > 0
            ? retryAfterRemediation(cause.retryAfterMs)
            : "Check the registry URL and network access, then retry lando init.",
        ...(cause.retryAfterMs === undefined ? {} : { retryAfterMs: cause.retryAfterMs }),
      });
    }
    throw sourceError({
      message: `Could not fetch registry recipe id "${id}" from ${registryUrl}: ${causeMessage(cause)}`,
      source: id,
      kind: "registry-failed",
      remediation: "Check the registry URL and network access, then retry lando init.",
    });
  }

  if (response === undefined) {
    throw sourceError({
      message: `Recipe id "${id}" was not found in the registry ${registryUrl}.`,
      source: id,
      kind: "recipe-not-found",
      remediation: "Check the recipe id and retry lando init.",
    });
  }

  let decoded: RecipeRegistryResponseType;
  try {
    decoded = decodeRegistryResponse(response);
  } catch (cause) {
    throw sourceError({
      message: `Registry response for recipe id "${id}" from ${registryUrl} was invalid: ${causeMessage(cause)}`,
      source: id,
      kind: "registry-invalid",
      remediation: "Report the registry response and retry with a valid recipe id.",
    });
  }

  const { resolution } = decoded;
  const sourcePath = options.path ?? resolution.path;
  const resolved =
    resolution.kind === "git"
      ? await resolveGitRecipeSource({
          url: resolution.url,
          sources: options.sources,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(sourcePath === undefined ? {} : { path: sourcePath }),
          ...(options.onWarn === undefined ? {} : { onWarn: options.onWarn }),
        })
      : await resolveTarballRecipeSource({
          url: resolution.url,
          sources: options.sources,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(sourcePath === undefined ? {} : { path: sourcePath }),
          ...(resolution.checksum === undefined ? {} : { checksum: resolution.checksum }),
          ...(options.onWarn === undefined ? {} : { onWarn: options.onWarn }),
        });

  return { ...resolved, id };
};
