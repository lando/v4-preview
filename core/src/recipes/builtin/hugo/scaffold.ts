import { renderStarterWelcome } from "@lando/container-runtime/http-status-page";
import { starterFiles } from "../starter-files.ts";

const starter = starterFiles("hugo");

export const HUGO_SCAFFOLD = {
  "hugo.toml": `baseURL = '/'
locale = 'en-us'
title = '{{ app.name }}'
`,
  "archetypes/default.md": starter("archetypes/default.md"),
  "content/_index.md": `+++
title = 'Welcome'
+++

Your Hugo site is ready. Add your first post:

\`lando hugo new content posts/hello.md\`
`,
  "layouts/baseof.html": starter("layouts/baseof.html"),
  "layouts/home.html": renderStarterWelcome("hugo"),
  "layouts/single.html": starter("layouts/single.html"),
  "layouts/list.html": starter("layouts/list.html"),
} as const;
