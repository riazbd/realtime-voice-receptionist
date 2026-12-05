/**
 * Headless Chrome check for the phase 1 UI. Not part of `npm test` because it
 * needs a real Chrome install and a running dev server.
 *
 *   node scripts/ui-check.mjs
 */
import { chromium } from "playwright";
import path from "node:path";

const speechFile = path.resolve("tests/fixtures/ui-speech.wav");
const base = process.env.BASE_URL ?? "http://localhost:5173";

const browser = await chromium.launch({
  channel: "chrome",
  headless: true,
  args: [
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    `--use-file-for-fake-audio-capture=${speechFile}`,
    "--no-sandbox",
  ],
});

const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors = [];
page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
page.on("console", (message) => {
  if (message.type() === "error") errors.push(`console: ${message.text()}`);
});

await page.goto(base, { waitUntil: "networkidle" });
await page.click("#call-btn");

await page.waitForFunction(
  () => document.querySelectorAll(".bubble.caller:not(.pending)").length > 0,
  undefined,
  { timeout: 45_000 },
);

const transcript = await page.locator(".bubble.caller .text").last().innerText();
const meta = await page.locator(".bubble.caller .info").last().innerText();
const status = await page.locator("#status-text").innerText();
await page.waitForFunction(
  () => {
    const bubbles = [...document.querySelectorAll(".bubble.assistant")];
    const last = bubbles.at(-1);
    return bubbles.length >= 2 && last?.dataset.done === "true" && (window.__callDebug?.scheduledMs() ?? 0) > 0;
  },
  undefined,
  { timeout: 45_000 },
);
const scheduledMs = await page.evaluate(() => window.__callDebug?.scheduledMs() ?? 0);
const reply = await page.locator(".bubble.assistant .text").last().innerText();
await page.waitForTimeout(600);
await page.screenshot({ path: "tests/fixtures/phase1-phone.png" });

const dashboard = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await dashboard.goto(`${base}/dashboard.html`, { waitUntil: "networkidle" });
await dashboard.waitForTimeout(700);
const rows = await dashboard.locator("#rows tr").count();
const detail = await dashboard.locator("#rows tr").first().innerText();
await dashboard.screenshot({ path: "tests/fixtures/phase1-dashboard.png" });

console.log(JSON.stringify({ transcript, meta, status, reply, scheduledMs, rows, detail, errors }, null, 2));

await browser.close();
if (errors.length) process.exitCode = 1;
