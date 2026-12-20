/** Fixture-root spec that derives the sibling `.lando.yml` from a bundled recipe. */
export const RECIPE_FIXTURE_FILE_NAME = "recipe-fixture.yml";

/** Static fixture roots in lookup order; a local name shadows its shared counterpart. */
export const guideFixtureRoots = (guideId: string | undefined, guideRoot = "docs/guides") => {
  const shared = { dir: `${guideRoot}/fixtures`, scope: "shared" } as const;
  return guideId === undefined
    ? ([shared] as const)
    : ([{ dir: `${guideRoot}/${guideId}/fixtures`, scope: "local" }, shared] as const);
};

/** Select the first exact name, including entries the caller will diagnose as unusable. */
export const firstGuideFixture = <Entry extends { readonly name: string }>(
  name: string,
  entries: Iterable<Entry>,
): Entry | undefined => {
  for (const entry of entries) if (entry.name === name) return entry;
  return undefined;
};
