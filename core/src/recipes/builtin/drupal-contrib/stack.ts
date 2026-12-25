export const contribMountTarget = (type: string, project: string): string =>
  `/app/web/${type}s/custom/${project}`;

export const contribSyncArgv = [
  "lando-drupal-contrib-sync",
  "{{ recipe.type }}",
  "{{ recipe.project }}",
  "{{ recipe.drupal }}",
] as const;
