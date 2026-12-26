/** What conversion writes on a PHP service that serves its pages with Apache. */
export const LANDO3_PHP_APACHE = { allowOverride: true };
/** The PATH of a service the app runs its own commands in. */
export const LANDO3_PHP_PATH =
  "/app/vendor/bin:/app/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/var/www/.composer/vendor/bin";
export const LANDO3_NODE_PATH =
  "/app/node_modules/.bin:/var/www/.npm-global/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
