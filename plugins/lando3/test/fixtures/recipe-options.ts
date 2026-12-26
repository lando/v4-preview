import type { RecipeSnapshot } from "@lando/sdk/schema";

const php = { kind: "enum", values: ["8.1", "8.2", "8.3", "8.4", "8.5", "8.6"] } as const;
const webroot = { kind: "string", pattern: "^[A-Za-z0-9._/-]+$" } as const;
const wordpress = {
  optionTypes: { php, redis: { kind: "boolean" } },
  defaults: { php: "8.4", redis: false },
} as const;
const mysqlFamily = [
  "mariadb:11.4",
  "mariadb:11.8",
  "mariadb:10.11",
  "mysql:8.0",
  "mysql:8.4",
  "mysql:9.7",
] as const;
const lamp = {
  optionTypes: {
    php,
    webroot,
    database: {
      kind: "enum",
      values: mysqlFamily,
    },
    composer: { kind: "enum", values: ["2", "2.7.7", false] },
  },
  defaults: { php: "8.4", webroot: ".", database: "mariadb:11.4", composer: "2" },
} as const;
const drupal = {
  optionTypes: {
    php,
    webroot,
    drupal: { kind: "enum", values: ["11", "12"] },
    webserver: { kind: "enum", values: ["apache", "nginx"] },
    database: {
      kind: "enum",
      values: [...mysqlFamily, "postgres:18", "postgres:19", "postgres:17", "postgres:16"],
    },
    composer: { kind: "enum", values: ["2", "2.7.7"] },
  },
  defaults: {
    php: "8.4",
    composer: "2",
    webroot: "web",
    drupal: "11",
    webserver: "apache",
    database: "mariadb:11.4",
  },
} as const;

export const recipeOptions: ReadonlyMap<string, Pick<RecipeSnapshot, "optionTypes" | "defaults">> = new Map<
  string,
  Pick<RecipeSnapshot, "optionTypes" | "defaults">
>([
  ["drupal", drupal],
  ["lamp", lamp],
  ["wordpress", wordpress],
]);
