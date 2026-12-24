/** The PHP settings Lando 3 shipped that Lando 4 does not. */
const INI = {
  memory_limit: "1G",
  error_reporting: "E_ALL & ~E_DEPRECATED",
};

/** What conversion writes on a PHP or Node.js service that sets none of it. */
export const LANDO3_PHP = {
  ini: INI,
  environment: {
    PATH: "/app/vendor/bin:/app/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/var/www/.composer/vendor/bin",
  },
};
/** The same on one that serves its pages with Apache. */
export const LANDO3_PHP_APACHE = { ...LANDO3_PHP, allowOverride: true };
export const LANDO3_NODE = {
  environment: {
    PATH: "/app/node_modules/.bin:/var/www/.npm-global/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  },
};
