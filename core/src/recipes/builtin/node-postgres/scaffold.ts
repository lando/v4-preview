import { findBundledTemplate } from "@lando/scaffold/bundled-templates";

const files = findBundledTemplate("node-postgres")?.directories.get("files");
const starter = (path: string) => {
  const encoded = files?.get(path);
  if (encoded === undefined) throw new Error(`Missing bundled Node + Postgres starter file: ${path}`);
  return Buffer.from(encoded, "base64").toString("utf8");
};

// Direct init uses the recipe renderer. Preserve its placeholder and snapshot digest.
export const NODE_POSTGRES_PACKAGE_JSON_TEMPLATE = starter("package.json.tmpl").replace(
  "{{ json(instance) }}",
  '"{{ app.name }}"',
);
export const NODE_POSTGRES_SERVER_JS = starter("server.js");
