import type { RecipeConfigLayer } from "@lando/sdk/schema";

export const DRUPAL_CHROME_IMAGE = "selenium/standalone-chromium:155.0-20261010";

const chrome = {
  type: "compose",
  image: DRUPAL_CHROME_IMAGE,
  appMount: false,
  home: false,
  shm_size: "2gb",
  healthcheck: {
    kind: "command",
    command: ["/opt/bin/check-grid.sh"],
    intervalSeconds: 5,
    retries: 24,
  },
} as const;

export const drupalDatabaseUrl =
  '{{ startsWith(recipe.database, "postgres") ? "pgsql" : "mysql" }}://{{ url.encodeComponent(services.database.creds.user) }}:{{ url.encodeComponent(services.database.creds.password) }}@database:{{ services.database.port }}/{{ url.encodeComponent(services.database.creds.database) }}';

export const drupalTestingConfig = (webroot: string) =>
  ({
    services: {
      chrome,
      appserver: {
        depends_on: ["database", "chrome"],
        environment: {
          SIMPLETEST_BASE_URL:
            '{{ eq(recipe.webserver, "nginx") ? "http://edge" : "http://appserver" }}:{{ eq(recipe.webserver, "nginx") ? services.edge.port : service.port }}',
          SIMPLETEST_DB: drupalDatabaseUrl,
          BROWSERTEST_OUTPUT_DIRECTORY: `${webroot}/sites/simpletest/browser_output`,
          // Drupal 11 and 12 select the old WebDriver protocol unless w3c is true.
          MINK_DRIVER_ARGS_WEBDRIVER:
            '["chrome", {"browserName":"chrome","goog:chromeOptions":{"w3c":true,"args":["--headless=new","--disable-gpu","--no-sandbox"]}}, "http://chrome:4444"]',
        },
      },
    },
    tooling: {
      phpunit: {
        service: "appserver",
        user: "www-data",
        description: "Run Drupal PHPUnit tests as the web server user, from your current directory.",
        cmd: ["/app/vendor/bin/phpunit", "-c", `${webroot}/core`],
        wrapper: true,
      },
    },
  }) as const;

export const drupalSiteTestingVariants = [
  {
    when: "{{ recipe.testing }}",
    config: drupalTestingConfig('{{ path.resolve("/app", recipe.webroot) }}'),
  },
] as const satisfies readonly RecipeConfigLayer[];
