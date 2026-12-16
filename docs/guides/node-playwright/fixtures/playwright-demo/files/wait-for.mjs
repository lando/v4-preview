import { chromium } from "@playwright/test";

const [url, selector] = process.argv.slice(2);
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(url);
await page.locator(selector).first().waitFor();
console.log(`found ${selector}`);
await browser.close();
