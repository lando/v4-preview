/**
 * What the docs llms serializer prints from a guide. lint:guides reads the same rules so that a
 * fixture the serializer cannot print fails lint instead of the docs build.
 */

/** Files the serializer prints for a `<UseFixture>` fixture, in print order; it needs at least one. */
export const SERIALIZED_FIXTURE_FILES = [
  ".lando.yml",
  "recipe.yml",
  ".lando.ts",
  ".lando.stop",
  "package.json",
] as const;

const UNSERIALIZED_COMPONENTS: ReadonlySet<string> = new Set([
  "Hidden",
  "Skip",
  "Cleanup",
  "Inspect",
  "Fetch",
]);

/** Whether the serializer prints an element and its children, given its name and `render` prop. */
export const isSerializedElement = (name: string, render: unknown): boolean =>
  render !== false && !UNSERIALIZED_COMPONENTS.has(name);
