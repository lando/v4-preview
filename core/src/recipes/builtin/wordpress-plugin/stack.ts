import { CONTAINER_HELPER_ENGINE_EXECUTABLE } from "@lando/container-runtime/container-helper";

export const wordpressPluginMountTarget = (type: string, slug: string): string =>
  `/app/wp-content/${type}s/${slug}`;

/** The sync helper's arguments; runs through the mounted helper engine without adding a PATH shim. */
export const wordpressPluginSyncArgv = [
  CONTAINER_HELPER_ENGINE_EXECUTABLE,
  "wordpress-plugin-sync",
  "{{ recipe.type }}",
  "{{ recipe.slug }}",
  "{{ recipe.wordpress }}",
] as const;
