/**
 * Lando v4 build configuration — the bundled-artifact "ship list".
 *
 * Read by:
 *   - `scripts/build-bundled-plugins.ts` (regenerates `src/plugins/generated/*`)
 *   - `scripts/build-bundled-recipes.ts` (regenerates the two tables in `scaffold/src/generated/`)
 *   - `scripts/build-bundled-plugin-templates.ts`
 *   - `scripts/codegen.ts` (the orchestrator)
 *   - `scripts/release.ts` (the release pipeline)
 *
 * Removing an entry here and rebuilding produces a binary that omits the
 * artifact without any code edit under `src/`.
 */

export interface BundledPluginEntry {
  /** Plugin package name (resolves through the workspace). */
  readonly name: string;
  /** Workspace path relative to the repo root. */
  readonly path: string;
  readonly compose?: {
    /** Named factory export on the plugin package used instead of its `plugin` export. */
    readonly factoryExport: string;
    /** Module + export supplying the factory's single argument. */
    readonly ports: {
      readonly module: string;
      readonly export: string;
      readonly arguments?: readonly { readonly module: string; readonly export: string }[];
    };
  };
  /** Contribution summary embedded in the bundled manifest. */
  readonly contributes?: {
    readonly providers?: ReadonlyArray<string>;
    readonly serviceTypes?: ReadonlyArray<string>;
    readonly loggers?: ReadonlyArray<string>;
    readonly renderers?: ReadonlyArray<string>;
    readonly fileSyncEngines?: ReadonlyArray<string>;
    readonly certificateAuthorities?: ReadonlyArray<string>;
    readonly routerServices?: ReadonlyArray<string>;
    readonly sshServices?: ReadonlyArray<string>;
    readonly secretStores?: ReadonlyArray<string>;
    readonly globalServices?: ReadonlyArray<string>;
    readonly templateEngines?: ReadonlyArray<string>;
    readonly subscribers?: ReadonlyArray<{
      readonly id: string;
      readonly module: string;
    }>;
  };
}

export interface BundledRecipeEntry {
  /** Recipe id (matches the directory name under `recipes/<id>/`). */
  readonly id: string;
}

export interface BundledPluginTemplateEntry {
  /** Template id (matches the directory under `plugin-templates/<id>/`). */
  readonly id: string;
}

export interface BuildConfig {
  readonly bundledPlugins: ReadonlyArray<BundledPluginEntry>;
  readonly bundledRecipes: ReadonlyArray<BundledRecipeEntry>;
  readonly bundledPluginTemplates: ReadonlyArray<BundledPluginTemplateEntry>;
}

export const buildConfig: BuildConfig = {
  bundledPlugins: [
    { name: "@lando/provider-lando", path: "plugins/provider-lando", contributes: { providers: ["lando"] } },
    {
      name: "@lando/provider-docker",
      path: "plugins/provider-docker",
      contributes: { providers: ["docker"] },
    },
    {
      name: "@lando/provider-podman",
      path: "plugins/provider-podman",
      contributes: { providers: ["podman"] },
    },
    {
      name: "@lando/service-lando",
      path: "plugins/service-lando",
      contributes: { serviceTypes: ["node:lts", "postgres"], globalServices: ["mailpit"] },
    },
    { name: "@lando/renderer-lando", path: "plugins/renderer-lando", contributes: { renderers: ["lando"] } },
    {
      name: "@lando/notify-lando",
      path: "plugins/notify-lando",
      contributes: {
        subscribers: [{ id: "notify-command-terminal", module: "@lando/notify-lando/notify" }],
      },
    },
    {
      name: "@lando/file-sync-mutagen",
      path: "plugins/file-sync-mutagen",
      contributes: { fileSyncEngines: ["mutagen"] },
    },
    {
      name: "@lando/ca-mkcert",
      path: "plugins/ca-mkcert",
      contributes: { certificateAuthorities: ["mkcert"] },
    },
    {
      name: "@lando/proxy-traefik",
      path: "plugins/proxy-traefik",
      contributes: { routerServices: ["traefik"], globalServices: ["traefik"] },
    },
    {
      name: "@lando/ssh-agent",
      path: "plugins/ssh-agent",
      contributes: { sshServices: ["sidecar"], globalServices: ["ssh-agent"] },
    },
    {
      name: "@lando/secret-store-1password",
      path: "plugins/secret-store-1password",
      contributes: { secretStores: ["1password"] },
    },
    {
      name: "@lando/template-mustache",
      path: "plugins/template-mustache",
      contributes: { templateEngines: ["mustache"] },
    },
    { name: "@lando/sql", path: "plugins/sql" },
    { name: "@lando/schedule", path: "plugins/schedule" },
    { name: "@lando/github-actions", path: "plugins/github-actions" },
    { name: "@lando/lando4", path: "plugins/lando4" },
    {
      name: "@lando/lando3",
      path: "plugins/lando3",
      compose: {
        factoryExport: "makeLando3Plugin",
        ports: {
          module: "../../recipes/lando3-ports.ts",
          export: "loadLando3TranslatorPorts",
          arguments: [{ module: "@lando/service-lando", export: "serviceTypeFacts" }],
        },
      },
    },
  ],
  bundledRecipes: [
    { id: "node-postgres" },
    { id: "wordpress" },
    { id: "bedrock" },
    { id: "laravel" },
    { id: "symfony" },
    { id: "lamp" },
    { id: "backdrop" },
    { id: "craft" },
    { id: "joomla" },
    { id: "lemp" },
    { id: "node-api" },
    { id: "mean" },
    { id: "astro" },
    { id: "sveltekit" },
    { id: "nextjs" },
    { id: "django" },
    { id: "drupal" },
    { id: "drupal-cms" },
    { id: "drupal-contrib" },
    { id: "wordpress-plugin" },
    { id: "ghost-theme" },
    { id: "fastapi" },
    { id: "rails" },
    { id: "jekyll" },
    { id: "hugo" },
    { id: "eleventy" },
    { id: "empty" },
    { id: "node-ts" },
    { id: "toolbox" },
  ],
  bundledPluginTemplates: [],
};
