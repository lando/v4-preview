import type { RecipeSource } from "@lando/sdk/schema";
import { staticWebService } from "../source-web.ts";
import { HUGO_BUILD_ARTIFACT } from "./install.ts";

export const source = {
  id: "hugo",
  title: "Hugo",
  description: "Hugo static site with a Node-based build helper and an nginx static frontend.",
  version: "0.1.0",
  authors: ["Lando Core Team"],
  tags: ["hugo", "static"],
  config: {
    lando: "^4",
    primary: "builder",
    services: {
      builder: {
        type: "node:lts",
        build: { artifact: HUGO_BUILD_ARTIFACT },
        command: "hugo server --bind 0.0.0.0 --port {{ service.port }}",
        port: 1313,
      },
      web: staticWebService("public"),
    },
    tooling: {
      hugo: {
        service: "builder",
        description: "Run the Hugo CLI inside the builder service.",
        cmds: ["hugo"],
        wrapper: true,
      },
    },
  },
  files: [
    { src: "assets/hugo.toml.tmpl", dest: "hugo.toml" },
    { src: "assets/archetypes/default.md", dest: "archetypes/default.md" },
    { src: "assets/content/_index.md", dest: "content/_index.md" },
    { src: "assets/layouts/baseof.html", dest: "layouts/baseof.html" },
    { src: "assets/layouts/home.html", dest: "layouts/home.html" },
    { src: "assets/layouts/single.html", dest: "layouts/single.html" },
    { src: "assets/layouts/list.html", dest: "layouts/list.html" },
  ],
  messages: [{ text: "Run 'lando start' inside the new app directory to serve the Hugo site." }],
} as const satisfies RecipeSource;
