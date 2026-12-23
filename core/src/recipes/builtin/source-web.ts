import type { RecipeConfigLayer, RecipeSourceOption } from "@lando/sdk/schema";

export const defaultRoutes = [
  { hostname: "{{ app.name }}.{{ proxy.defaultDomain }}", scheme: "both" },
] as const;

export const httpsRoutes = [
  { hostname: "{{ app.name }}.{{ proxy.defaultDomain }}", scheme: "https" },
] as const;

export const databaseUrl = (scheme: string) =>
  `${scheme}://{{ url.encodeComponent(services.database.creds.user) }}:{{ url.encodeComponent(services.database.creds.password) }}@database:{{ services.database.port }}/{{ url.encodeComponent(services.database.creds.database) }}`;

export const postgresUrl = databaseUrl("postgresql");

export const nodeOption = {
  type: { kind: "enum", values: ["lts", "22", "24", "26"] },
  default: "lts",
  prompt: { message: "Node version" },
} as const satisfies RecipeSourceOption;

export const redisOption = {
  type: { kind: "boolean" },
  default: false,
  prompt: { message: "Add a Redis cache service?" },
} as const satisfies RecipeSourceOption;

export const nodeWebService = (port: number, environment: Readonly<Record<string, string>>) => ({
  type: "node:{{ recipe.node }}",
  port,
  environment,
  routes: defaultRoutes,
});

export const optionalWebDatabase = {
  when: '{{ ne(recipe.database, "none") }}',
  config: {
    services: {
      web: { depends_on: ["database"] },
      database: { type: "{{ recipe.database }}" },
    },
  },
} as const satisfies RecipeConfigLayer;

export const staticWebService = (webroot: string) => ({
  type: "static:nginx",
  appMount: { target: "/app" },
  webroot,
  routes: defaultRoutes,
});
