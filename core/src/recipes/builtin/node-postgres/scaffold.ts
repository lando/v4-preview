import { starterFiles } from "../starter-files.ts";

const starter = starterFiles("node-postgres");

// Direct init uses the recipe renderer. Preserve its placeholder and snapshot digest.
export const NODE_POSTGRES_PACKAGE_JSON_TEMPLATE = starter("package.json.tmpl").replace(
  "{{ json(instance) }}",
  '"{{ app.name }}"',
);
export const NODE_POSTGRES_SERVER_JS = starter("server.js");
