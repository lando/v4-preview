import { starterFiles, starterPackageJson } from "../starter-files.ts";

export const NODE_POSTGRES_PACKAGE_JSON_TEMPLATE = starterPackageJson("node-postgres");
export const NODE_POSTGRES_SERVER_JS = starterFiles("node-postgres")("server.js");
