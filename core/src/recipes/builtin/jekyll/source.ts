import type { RecipeSource } from "@lando/sdk/schema";
import { staticWebService } from "../source-web.ts";

export const source = {
  id: "jekyll",
  title: "Jekyll",
  description: "Jekyll static site with a Ruby build service and an nginx static frontend.",
  version: "0.1.0",
  authors: ["Lando Core Team"],
  tags: ["jekyll", "ruby", "static"],
  config: {
    lando: "^4",
    primary: "builder",
    services: {
      builder: {
        type: "ruby:3.3",
        framework: "none",
        build: {
          artifact: [
            "apt-get update && apt-get install -y --no-install-recommends build-essential libssl-dev zlib1g-dev",
          ],
        },
        command: "bundle exec jekyll serve --host 0.0.0.0 --port {{ service.port }}",
        port: 4000,
      },
      web: staticWebService("_site"),
    },
    tooling: {
      jekyll: {
        service: "builder",
        description: "Run the Jekyll CLI inside the builder service.",
        cmds: ["bundle exec jekyll"],
        wrapper: true,
        whenStopped: "park",
      },
      bundle: {
        service: "builder",
        description: "Run Bundler inside the builder service.",
        cmds: ["bundle"],
        wrapper: true,
        whenStopped: "park",
      },
    },
  },
  messages: [
    {
      text: "Inside the new app directory, create the site and install its gems with 'lando bundle' and 'lando jekyll', which work before the first start, then run 'lando start' to serve the Jekyll site.",
    },
  ],
} as const satisfies RecipeSource;
