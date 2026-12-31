import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import { missingRootSources } from "@lando/engine/operations/missing-root-sources";
import { getJsonSchemaWithDeprecations } from "@lando/sdk/schema";
import { Predicate } from "effect";
import {
  type BucketSite,
  INTERNAL_PERSISTED_STORES,
  UNREGISTERED_DURABLE_BUCKETS,
} from "../../../scripts/persisted-stores/internal-stores.ts";
import {
  enumFields,
  findDurableBucketSites,
  lifecycleProblems,
} from "../../../scripts/persisted-stores/store-registration.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const siteKey = ({ file, schema }: BucketSite): string => `${file} (schema: ${schema})`;

const appOwnershipProblems = (owner: string, declared: unknown): ReadonlyArray<string> => {
  if (declared === "not-per-app") return [];
  if (!Predicate.isObject(declared) || !("retiredBy" in declared) || !("foundBy" in declared))
    return [`${owner}: declare appOwnership, or "not-per-app".`];
  const { retiredBy, foundBy } = declared;
  const reason = Predicate.hasProperty(foundBy, "notNeeded") ? foundBy.notNeeded : undefined;
  return [
    ...(typeof retiredBy === "string" && retiredBy.trim() !== "" ? [] : [`${owner}: say what retires it.`]),
    ...((typeof foundBy === "string" && Object.hasOwn(missingRootSources, foundBy)) ||
    (typeof reason === "string" && reason.trim() !== "")
      ? []
      : [`${owner}: name the apps:gc source that finds it, or why none is needed.`]),
  ];
};

describe("durable StateStore buckets", () => {
  test("every durable bucket spec is registered or exempted, and every listing still matches a spec", async () => {
    const sites = await findDurableBucketSites(REPO_ROOT);
    const listed = [
      ...INTERNAL_PERSISTED_STORES.map((store) => ({ key: siteKey(store.source), owner: store.id })),
      ...UNREGISTERED_DURABLE_BUCKETS.map((site) => ({ key: siteKey(site), owner: "exemption" })),
    ];
    const listedKeys = new Set(listed.map(({ key }) => key));
    const siteKeys = new Set(sites.map(siteKey));

    const unlisted = sites
      .filter((site) => !listedKeys.has(siteKey(site)))
      .map(
        (site) =>
          `${site.file}:${site.line} opens durable bucket schema ${site.schema}; register it in INTERNAL_PERSISTED_STORES or exempt it in UNREGISTERED_DURABLE_BUCKETS with a reason.`,
      );
    const stale = listed
      .filter(({ key }) => !siteKeys.has(key))
      .map(({ key, owner }) => `${owner}: ${key} no longer matches a durable bucket spec.`);
    const duplicated = listed
      .filter(({ key }, index) => listed.findIndex((other) => other.key === key) !== index)
      .map(({ key }) => `${key} is listed more than once.`);

    expect(sites.length).toBeGreaterThan(0);
    expect([...unlisted, ...stale, ...duplicated]).toEqual([]);
  });

  test("discovers escaped property names while excluding cache buckets and split fields", async () => {
    const root = await mkdtemp(resolve(tmpdir(), "lando-bucket-sites-"));
    try {
      const file = "core/src/buckets.ts";
      await Bun.write(
        resolve(root, file),
        String.raw`const durable = { k\u0065y: id, "sche\x6da": Example, version: 1 };
const cache = { key: id, "sche\x6da": Example, version: 1, root: "userCache" };
const unrelated = [{key:id}, {"sche\x6da": Example, version: 1}];`,
      );
      expect(await findDurableBucketSites(root)).toEqual([{ file, line: 1, schema: "Example" }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("every store says how a destroyed app's record goes and how apps:gc finds the app", () => {
    const problems = [
      ...INTERNAL_PERSISTED_STORES.map(({ id, appOwnership }) => ({ owner: id, appOwnership })),
      ...UNREGISTERED_DURABLE_BUCKETS.map((site) => ({
        owner: siteKey(site),
        appOwnership: site.appOwnership,
      })),
    ].flatMap(({ owner, appOwnership }) => appOwnershipProblems(owner, appOwnership));

    expect(problems).toEqual([]);
    expect(appOwnershipProblems("undeclared", undefined)).toHaveLength(1);
    expect(appOwnershipProblems("unfound", { retiredBy: "destroy", foundBy: "nowhere" })).toHaveLength(1);
    expect(appOwnershipProblems("unretired", { retiredBy: "", foundBy: "appliedState" })).toHaveLength(1);
  });

  test.each(INTERNAL_PERSISTED_STORES.map((store) => [store.id, store] as const))(
    "%s declares the lifecycle of every stored status, phase, or state enum",
    (_id, store) => {
      const document = getJsonSchemaWithDeprecations(store.schema, { onExcessProperty: "ignore" });

      expect(lifecycleProblems(store.lifecycle, enumFields(document))).toEqual([]);
    },
  );
});
