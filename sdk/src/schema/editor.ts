/** Public root of the docs site; a guide at `docs/guides/<path>.mdx` is served at `guides/<path>/`. */
export const LANDO_DOCS_URL = "https://lando.github.io/v4-preview/";

/**
 * Public URL of the draft-07 Landofile JSON Schema that editors load.
 * The docs build publishes `landofile.schema.json` at exactly this URL, and
 * new Landofiles reference it in their `yaml-language-server` modeline.
 */
export const LANDOFILE_EDITOR_SCHEMA_URL = `${LANDO_DOCS_URL}schemas/landofile.schema.json`;
