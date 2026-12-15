import { chromium } from "@playwright/test";

const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto("http://desktop:7900/?autoconnect=1&resize=scale&password=secret");
await page.waitForSelector("html.noVNC_connected");
console.log("viewer connected");
await browser.close();
