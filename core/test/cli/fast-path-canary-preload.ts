const CANARY_MODULES = [
  { marker: "effect", filter: /node_modules[\\/]effect[\\/]dist[\\/].*\.js$/ },
  { marker: "@oclif/core", filter: /node_modules[\\/]@oclif[\\/].*\.js$/ },
  { marker: "@lando/sdk", filter: /[\\/]sdk[\\/]src[\\/](?!(?:digest|yaml)[\\/]).*\.ts$/ },
  {
    marker: "renderers",
    filter: /[\\/](?:plugins[\\/]renderer-lando|node_modules[\\/]@lando[\\/]renderer-lando)[\\/].*\.ts$/,
  },
  {
    // The engine's own plugin readers live under a `plugins` directory too; they load no plugin.
    marker: "plugins",
    filter:
      /(?<![\\/]engine[\\/]src)[\\/](?:plugins[\\/](?!renderer-lando[\\/])|node_modules[\\/]@lando[\\/](?!sdk[\\/]|renderer-lando[\\/]|renderer[\\/]|core[\\/]|engine[\\/]|paths[\\/]|state-store[\\/]|container-runtime[\\/]|landofile[\\/]src[\\/]traversal-policy\.ts$)).*\.ts$/,
  },
] as const satisfies readonly { readonly marker: string; readonly filter: RegExp }[];

Bun.plugin({
  name: "fast-path-import-canary",
  setup(build) {
    for (const { marker, filter } of CANARY_MODULES) {
      build.onLoad({ filter }, (args) => {
        process.stderr.write(`[FAST_PATH_CANARY] ${marker} was imported on the fast path\n`);
        throw new Error(`[FAST_PATH_CANARY] ${marker} was imported on the fast path: ${args.path}`);
      });
    }
  },
});
