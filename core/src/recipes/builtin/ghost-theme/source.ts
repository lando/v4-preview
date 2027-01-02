import type { RecipeSource } from "@lando/sdk/schema";
import { defaultRoutes } from "../source-web.ts";

const contentDir = "/var/lib/ghost/content";
const themeDir = `${contentDir}/themes/local-theme`;

export const source = {
  id: "ghost-theme",
  title: "Ghost theme",
  description: "Develop a theme in a local Ghost 6 site with persistent SQLite and a mail inbox.",
  version: "0.1.0",
  authors: ["Lando Core Team"],
  tags: ["ghost", "theme", "sqlite", "mailpit"],
  config: {
    lando: "^4",
    primary: "ghost",
    pages: { admin: "ghost/" },
    services: {
      ghost: {
        type: "compose",
        image: "ghost:6-alpine",
        user: "1000:1000",
        appMount: themeDir,
        endpoints: ["http:2368"],
        routes: defaultRoutes,
        environment: {
          NODE_ENV: "development",
          url: "{{ service.url }}",
          database__connection__filename: `${contentDir}/data/ghost-dev.db`,
          mail__transport: "SMTP",
          mail__options__host: "inbox",
          mail__options__port: "{{ services.inbox.port }}",
        },
        depends_on: ["inbox"],
        storage: [contentDir],
        readiness: {
          kind: "http",
          url: "http://127.0.0.1:2368/ghost/api/admin/authentication/setup/",
          intervalSeconds: 1,
          retries: 90,
        },
      },
      inbox: { type: "mailpit" },
    },
    tooling: {
      gscan: {
        service: "ghost",
        description: "Check the theme for compatibility with Ghost 6.",
        cmd: ["/var/lib/ghost/current/node_modules/.bin/gscan", "--v6", "."],
        dir: themeDir,
        wrapper: true,
      },
    },
  },
  messages: [
    {
      text: "After 'lando start', run 'lando open admin' to activate your theme. Run 'lando info' for the site and inbox URLs.",
    },
  ],
} as const satisfies RecipeSource;
