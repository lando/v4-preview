export const drupalTool = (tool: "drush" | "dr" | "phpcs" | "phpcbf" | "phpstan", description: string) =>
  ({ service: "appserver", description, cmd: [":drupal-local", tool], wrapper: true }) as const;

export const siteDrush = drupalTool("drush", "Run Drush inside the appserver service.");

export const siteDr = drupalTool("dr", "Run dr inside the appserver service.");

export const siteQualityTooling = {
  phpcs: drupalTool("phpcs", "Run PHP_CodeSniffer inside the appserver service."),
  phpcbf: drupalTool("phpcbf", "Run phpcbf inside the appserver service."),
  phpstan: drupalTool("phpstan", "Run PHPStan inside the appserver service."),
} as const;

/**
 * Replaces the PHP service's own `composer` task, which parks a stopped service.
 * `build.app` creates the project and a parked start skips it, so Composer would
 * write a `composer.json` that the scaffold then adopts as an existing site.
 */
export const drupalComposer = {
  service: "appserver",
  description: "Run Composer inside the appserver service.",
  cmds: ["/usr/local/bin/composer"],
  wrapper: true,
} as const;
