#!/usr/bin/env bun
/**
 * bun run scripts/guide-image-report.ts prints a deterministic, offline JSON inventory.
 * --check reports observations for the named repository and compares similar tags.
 * Investigate missing tags upstream. This cannot detect registry moves or deprecations.
 *
 * The weekly stock-artifact-age-canary uses this module's inventory, checks, and
 * classification to report third-party guide images without changing any guide pin.
 */
import { dirname, posix, resolve } from "node:path";
import { authoredIncludeEntries, classify, normalizeInclude } from "@lando/landofile/include-source";
import { parseLandofile } from "@lando/sdk/landofile";
import { LandofileShape, canonicalImageReference } from "@lando/sdk/schema";
import { Effect, Predicate, Result, Schema } from "effect";
import { redactErrorMessage } from "./_maintenance-http.ts";
import { expectInvalidMarkers } from "./guides/fixture-marker.ts";
import { classifyFixtureLandofileName, collectGuideYamlFiles } from "./lint-guides-yaml-fixtures.ts";
import { stockArtifactReferences } from "./stock-artifact-inventory.ts";
import {
  type LookupOptions,
  type TagLookup,
  imageAddress,
  makeArtifactRegistry,
} from "./stock-artifact-registry.ts";

const guides = "docs/guides";
const publicRegistries = new Set(["docker.io", "ghcr.io", "quay.io", "mcr.microsoft.com"]);
const GUIDE_IMAGE_LOOKUP_BUDGET_MS = 5 * 60_000;

const { include, includes } = LandofileShape.schema.fields;
const decodeIncludes = Schema.decodeUnknownSync(Schema.Struct({ include, includes }));

export type GuideImageInventoryRow = {
  readonly image: string;
  readonly stock: boolean;
  readonly fixtures: readonly string[];
};

export type GuideImageCheckRow = GuideImageInventoryRow & {
  readonly status: "present" | "missing" | "unavailable" | "conflict" | "skipped";
  readonly skipped?: string;
  readonly listed?: boolean;
  readonly tagError?: string;
  readonly targetStatus?: "found" | "not-found" | "unavailable";
  readonly age?: TagLookup;
  readonly newer?: string | null;
};

export type GuideImageReport = {
  readonly rows: readonly GuideImageCheckRow[];
  readonly error?: string;
};

export const guideImageInventory = async (
  root = resolve(import.meta.dirname, ".."),
): Promise<readonly GuideImageInventoryRow[]> => {
  const files = new Set(await collectGuideYamlFiles(resolve(root, guides), guides));
  // A Set visits newly discovered fragments once, including conditional local sources.
  const pending = new Set([...files].filter((file) => classifyFixtureLandofileName(posix.basename(file))));
  const sources = new Map<string, Set<string>>();
  for (const file of pending) {
    const fixture = /^.+?\/fixtures\/([^/]+)\//u.exec(file);
    if (!fixture || /\blegacy\b/u.test(fixture[1] ?? "")) continue;
    const path = resolve(root, file);
    const content = await Bun.file(path).text();
    const parsed = Effect.runSync(Effect.result(parseLandofile({ file, content, cwd: dirname(path) })));
    if (Result.isFailure(parsed)) {
      if (expectInvalidMarkers(content).some((marker) => marker.stage === "schema" && marker.line === 1))
        continue;
      throw parsed.failure;
    }
    for (const entry of authoredIncludeEntries(decodeIncludes(parsed.success))) {
      const { source } = normalizeInclude(entry);
      if (classify(source) !== "local" || posix.isAbsolute(source)) continue;
      const target = posix.join(posix.dirname(file), source);
      if (target.startsWith(fixture[0]) && files.has(target)) pending.add(target);
    }
    const services = parsed.success.services;
    if (!Predicate.isObject(services)) continue;
    for (const service of Object.values(services)) {
      if (!Predicate.isObject(service) || typeof service.image !== "string") continue;
      const image = canonicalImageReference(service.image);
      const address = imageAddress(image);
      if (!address?.registry || /(^|\.)example\.com$/iu.test(address.registry) || image.includes("/example/"))
        continue;
      const paths = sources.get(image) ?? new Set<string>();
      paths.add(file);
      sources.set(image, paths);
    }
  }
  const stock = new Set(stockArtifactReferences().map(canonicalImageReference));
  return [...sources.keys()].sort().map((image) => ({
    image,
    stock: stock.has(image),
    fixtures: [...(sources.get(image) ?? [])].sort(),
  }));
};

// Compare stable tags at the same precision, keeping variants such as -noble or -alpine.
// Dated Selenium builds carry the build date in place of a fixed variant.
const numericTag = /^(v|pg)?(\d+(?:\.\d+)*)(-\d{8}|-[a-z][\w.-]*)?$/u;
const order = new Intl.Collator("en", { numeric: true });
const tagFamily = (tag: string) => {
  const match = numericTag.exec(tag);
  if (!match?.[2]) return undefined;
  if (/^\d{8}$/u.test(match[2]) && match[3] === undefined && match[1] === undefined) return "DATE";
  const suffix = match[3]?.replace(/^-\d{8}$/u, "-DATE") ?? "";
  return `${match[1] ?? ""}${match[2].split(".").length}${suffix}`;
};

const priority = (row: GuideImageCheckRow) => {
  if (row.status === "conflict") return 1;
  if (row.status === "missing" || row.newer || row.age?.verdict === "stale") return 0;
  if (row.status === "unavailable" || row.age?.verdict === "unknown") return 1;
  return 2;
};

export const checkGuideImages = async (
  inventory: readonly GuideImageInventoryRow[],
  options: LookupOptions = {},
): Promise<readonly GuideImageCheckRow[]> => {
  const { observe, listTags } = makeArtifactRegistry(options);
  const listings = new Map<string, Awaited<ReturnType<typeof listTags>>>();
  const rows: GuideImageCheckRow[] = [];
  for (const row of inventory) {
    const { registry, repository, tag, digest } = imageAddress(row.image) ?? {};
    if (!registry || !repository || !publicRegistries.has(registry)) {
      rows.push({ ...row, status: "skipped", skipped: "unrecognized registry" });
      continue;
    }
    const observation = await observe(row.image);
    const { targetStatus } = observation;
    const checked = { ...row, ...observation };
    if (!tag || digest) {
      rows.push({ ...checked, status: "skipped", skipped: "digest pin has no mutable tag to compare" });
      continue;
    }
    const key = `${registry}/${repository}`;
    const listing = listings.get(key) ?? (await listTags(registry, repository));
    listings.set(key, listing);
    const listed = listing.tags?.includes(tag);
    if (!listing.tags || targetStatus === "unavailable") {
      rows.push({
        ...checked,
        status: "unavailable",
        ...(listed === undefined ? {} : { listed }),
        ...(listing.error === undefined ? {} : { tagError: listing.error }),
      });
      continue;
    }
    if (listed !== (targetStatus === "found")) {
      rows.push({ ...checked, status: "conflict", ...(listed === undefined ? {} : { listed }) });
      continue;
    }
    const family = tagFamily(tag);
    const newer =
      family === undefined
        ? undefined
        : (listing.tags
            .filter((candidate) => tagFamily(candidate) === family && order.compare(candidate, tag) > 0)
            .sort(order.compare)
            .at(-1) ?? null);
    rows.push({
      ...checked,
      status: listed ? "present" : "missing",
      ...(listed === undefined ? {} : { listed }),
      ...(newer === undefined ? {} : { newer }),
    });
  }
  return rows.sort((a, b) => priority(a) - priority(b));
};

const isActionable = (row: GuideImageCheckRow): boolean =>
  row.status === "conflict" || row.status === "missing" || Boolean(row.newer) || row.age?.verdict === "stale";

const isUnchecked = (row: GuideImageCheckRow): boolean =>
  !isActionable(row) &&
  (row.status === "unavailable" || row.status === "skipped" || row.age?.verdict === "unknown");

export type GuideImageSections = {
  readonly actionable: readonly GuideImageCheckRow[];
  readonly unchecked: readonly GuideImageCheckRow[];
  readonly current: readonly GuideImageCheckRow[];
};

export const partitionGuideImages = (report: GuideImageReport): GuideImageSections => ({
  actionable: report.rows.filter(isActionable),
  unchecked: report.rows.filter(isUnchecked),
  current: report.rows.filter((row) => !isActionable(row) && !isUnchecked(row)),
});

export const guideImageFinding = (row: GuideImageCheckRow): string => {
  const findings: string[] = [];
  if (row.status === "conflict") findings.push("conflict");
  if (row.status === "missing") findings.push("missing");
  if (row.newer) findings.push(`newer: ${row.newer}`);
  if (row.age?.verdict === "stale") findings.push("stale");
  return findings.join("; ");
};

export const guideImageUncheckedReason = (row: GuideImageCheckRow): string => {
  if (row.status === "skipped") return `skipped: ${row.skipped ?? "not checked"}`;
  if (row.status === "unavailable") {
    const reason = row.tagError ?? (row.age?.verdict === "unknown" ? row.age.detail : undefined);
    return `unavailable: ${reason ?? "registry lookup failed"}`;
  }
  if (row.age?.verdict === "unknown") return `unknown age: ${row.age.detail}`;
  return row.status;
};

export const loadGuideImages = async (
  options: LookupOptions = {},
  root?: string,
): Promise<GuideImageReport> => {
  try {
    const inventory = await guideImageInventory(root);
    const now = options.now ?? Date.now;
    const deadlineMs = options.deadlineMs ?? now() + GUIDE_IMAGE_LOOKUP_BUDGET_MS;
    const rows = await checkGuideImages(
      inventory.filter((row) => !row.stock),
      { ...options, deadlineMs },
    );
    return { rows };
  } catch (error) {
    return { rows: [], error: redactErrorMessage(error) };
  }
};

if (import.meta.main) {
  const inventory = await guideImageInventory();
  const rows = process.argv.includes("--check") ? await checkGuideImages(inventory) : inventory;
  console.log(JSON.stringify(rows, null, 2));
}
