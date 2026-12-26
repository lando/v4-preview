import type { RecipeSourceOption } from "@lando/sdk/schema";

// Reviewed choices for new projects. A service catalog addition alone should
// not change a recipe's prompts, defaults or framework compatibility.
export const mariaDatabases = ["mariadb:11.4", "mariadb:11.8", "mariadb:10.11"] as const;
export const mysqlDatabases = ["mysql:8.0", "mysql:8.4", "mysql:9.7"] as const;
export const postgresDatabases = [
  "postgres:18",
  "postgres:19",
  "postgres:17",
  "postgres:16",
  "postgres:15",
] as const;

export const mysqlFamilyOption = {
  type: { kind: "enum", values: [...mariaDatabases, ...mysqlDatabases] },
  default: "mariadb:11.4",
  prompt: { message: "Database" },
} as const satisfies RecipeSourceOption;
