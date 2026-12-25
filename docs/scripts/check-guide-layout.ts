import { join } from "node:path";
import { type Page, chromium } from "playwright-core";

const MOBILE = 390;
const DESKTOP = 1280;
const fixtureRoute = "guides/landofile/zero-services/";
const smokeRoutes = [
  fixtureRoute,
  "guides/recipes/canonical-public-transcript/",
  "guides/agent-native/mcp/",
  "recipes/lamp/",
] as const;

export type GuideLayoutMode = "smoke" | "all";

const measure = (page: Page) =>
  page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    content: document.documentElement.scrollWidth,
  }));

const fixture = async (page: Page) => {
  await page.evaluate(() => {
    const step = document.createElement("section");
    step.className = "lando-step";
    // Inert display text, not a command or an executable guide scenario.
    const text = "ordinary-example-".repeat(80);
    step.innerHTML = `
      <div class="lando-run"><pre><code>${text}</code></pre><figure class="lando-frame-output"><pre><code>${text}</code></pre></figure></div>
      <div class="lando-inline"><pre><code>${text}</code></pre></div>
      <figure class="lando-inspect"><pre><code>${text}</code></pre></figure>
      <div class="lando-verify"><p><code>${text}</code></p><pre><code>${text}</code></pre><figure class="lando-frame-output"><pre><code>${text}</code></pre></figure></div>
      <p class="lando-fixture"><small><code>${text}</code></small></p>
    `;
    step.id = "layout-regression-fixture";
    const content = document.querySelector(".sl-markdown-content");
    if (!content) throw new Error("Expected the guide content wrapper.");
    content.append(step);
  });
  return page.locator("#layout-regression-fixture pre").evaluateAll((blocks) =>
    blocks.map((block) => {
      block.scrollLeft = block.scrollWidth;
      return {
        scrollable:
          getComputedStyle(block).overflowX === "auto" || getComputedStyle(block).overflowX === "scroll",
        reachesEnd: block.scrollLeft > 0 && block.scrollLeft + block.clientWidth >= block.scrollWidth - 1,
      };
    }),
  );
};

export async function checkGuideLayout(
  outDir: string,
  siteUrl: string,
  mode: GuideLayoutMode,
): Promise<void> {
  const routes: string[] = [];
  if (mode === "all") {
    for (const pattern of ["guides/**/index.html", "recipes/**/index.html"])
      for await (const file of new Bun.Glob(pattern).scan({ cwd: outDir }))
        routes.push(file.replaceAll("\\", "/").replace(/index\.html$/, ""));
    routes.sort();
  } else {
    routes.push(...smokeRoutes);
  }
  if (routes.length === 0) throw new Error("Layout check found no built guide pages.");
  for (const route of smokeRoutes)
    if (!(await Bun.file(join(outDir, route, "index.html")).exists()))
      throw new Error(`Layout check guide is missing: ${route}`);

  // Use the runner's packaged Chrome (or an explicit local Chromium).
  // Never fall back to an unsandboxed browser.
  const executablePath = process.env.LANDO_DOCS_CHROMIUM;
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : { channel: "chrome" }),
    chromiumSandbox: true,
  });
  console.log(`Guide layout browser: ${browser.version()} (${mode} mode).`);
  const failures: string[] = [];
  try {
    for (const width of [MOBILE, DESKTOP]) {
      console.log(`Checking ${routes.length} guide pages at ${width}px.`);
      const context = await browser.newContext({
        viewport: { width, height: 844 },
        isMobile: width === MOBILE,
        deviceScaleFactor: 1,
        serviceWorkers: "block",
      });
      try {
        const origin = new URL(siteUrl).origin;
        await context.route("**/*", (route) =>
          new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
        );
        const page = await context.newPage();
        for (const route of routes) {
          const response = await page.goto(new URL(route, siteUrl).href, { waitUntil: "load" });
          if (!response?.ok()) throw new Error(`Unable to render ${route}: ${response?.status()}`);
          const { viewport, content } = await measure(page);
          if (viewport > width || content > width)
            failures.push(`${width}px ${route}: viewport ${viewport}px, content ${content}px`);
        }
        await page.goto(new URL(fixtureRoute, siteUrl).href, { waitUntil: "load" });
        const blocks = await fixture(page);
        const { viewport, content } = await measure(page);
        if (viewport > width || content > width)
          failures.push(`${width}px inert fixture: viewport ${viewport}px, content ${content}px`);
        if (blocks.length !== 6 || blocks.some((block) => !block.scrollable || !block.reachesEnd))
          failures.push(
            `${width}px inert fixture: expected all six long code blocks to scroll to their ends.`,
          );
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  if (failures.length > 0) throw new Error(`Guide layout check failed:\n${failures.join("\n")}`);
  console.log(
    `Guide layout check passed: ${routes.length} pages at ${MOBILE}px and ${DESKTOP}px, plus inert code fixture.`,
  );
}
