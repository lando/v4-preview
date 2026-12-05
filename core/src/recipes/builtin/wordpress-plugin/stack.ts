export const wordpressPluginMountTarget = (type: string, slug: string): string =>
  `/app/wp-content/${type}s/${slug}`;

/** The sync helper's arguments; the version stays one argument. */
export const wordpressPluginSyncArgv = [
  "lando-wordpress-plugin-sync",
  "{{ recipe.type }}",
  "{{ recipe.slug }}",
  "{{ recipe.wordpress }}",
] as const;
