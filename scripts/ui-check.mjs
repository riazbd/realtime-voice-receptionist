/**
 * End-to-end check of the web app in real Chrome, against a running dev setup
 * (`npm run dev`, database up). Not part of `npm test`: it needs Chrome, the
 * server and live speech/LLM providers.
 *
 *   node scripts/ui-check.mjs              # checks + screenshots in docs/screenshots
 *   node scripts/ui-check.mjs --reset      # first put the demo clinic back to its seed data
 *   BASE_URL=http://localhost:8787 node scripts/ui-check.mjs
 *
 * 1. A typed call books a visit, the booking lands on the schedule, and saying goodbye ends the call.
 * 2. A spoken call: Chrome's fake microphone plays a caller WAV (after a few
 *    seconds of silence), and Riley must hear and answer it.
 */
import { chromium } from "playwright";
import { execSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";

if (process.argv.includes("--reset")) execSync("npm run db:reset", { stdio: "ignore" });

const base = process.env.BASE_URL ?? "http://localhost:5173";
const shots = path.resolve("docs/screenshots");
mkdirSync(shots, { recursive: true });
const callerWav = path.resolve("tests/fixtures/ui-caller.wav");

const failures = [];
const check = (ok, message) => {
  console.log(`${ok ? "  ok  " : "  FAIL"} ${message}`);
  if (!ok) failures.push(message);
};

async function launch(extraArgs = []) {
  return chromium.launch({
    channel: "chrome",
    headless: true,
    args: ["--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required", ...extraArgs],
  });
}

function watchErrors(page) {
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => {
    if (m.type() === "error" && !/favicon/.test(m.text())) errors.push(m.text());
  });
  return errors;
}

async function riley(page, minLines, timeout = 45_000) {
  await page.waitForFunction((n) => document.querySelectorAll(".line.riley:not(.thinking)").length >= n, minLines, { timeout });
  // Let the line finish (the dock leaves "speaking" once the audio has played).
  await page.waitForFunction(() => !document.querySelector('.dock[data-phase="speaking"], .dock[data-phase="thinking"]'), undefined, { timeout });
}

async function typed(page, text, expectRileyLines) {
  await page.fill("#say", text);
  await page.keyboard.press("Enter");
  await riley(page, expectRileyLines);
}

// 1. Typed booking call, desktop
{
  const browser = await launch(["--use-fake-device-for-media-stream"]);
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const errors = watchErrors(page);
  await page.goto(base, { waitUntil: "networkidle" });
  check(await page.getByRole("heading", { name: "Call the front desk." }).isVisible(), "idle page shows the call prompt");
  await page.screenshot({ path: `${shots}/idle.png` });

  await page.getByRole("button", { name: "Call Riley" }).click();
  await riley(page, 1);
  check((await page.locator(".line.riley").first().innerText()).includes("Riley"), "Riley greets the caller");

  if (!(await page.locator("#say").count())) await page.getByRole("button", { name: "Type" }).click();
  await typed(page, "Do you have anything Friday afternoon for a cleaning?", 2);
  const activity = await page.locator(".activity").allInnerTexts();
  check(activity.some((a) => /opening/i.test(a)), `schedule lookup shown in plain words (${activity.join(" | ")})`);

  await typed(page, "The first one works. My name is Sam Carter and my number is 555 010 0142.", 3);
  await typed(page, "Yes, that's right.", 4);
  await page.waitForSelector(".appt[data-new]", { timeout: 15_000 }).catch(() => {});
  check((await page.locator(".appt[data-new]").count()) > 0, "the new booking lands on the schedule");
  const heard = await page.locator(".line.riley .meta").allInnerTexts();
  check(heard.some((t) => /Answered in/.test(t)), `reply speed shown (${heard.at(-1) ?? "none"})`);
  await page.screenshot({ path: `${shots}/call.png` });

  await page.getByRole("button", { name: "How fast" }).click();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${shots}/speed.png` });
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "About this demo" }).click();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${shots}/about.png` });
  await page.keyboard.press("Escape");

  // Saying goodbye ends the call by itself, after Riley's goodbye has played.
  await page.fill("#say", "No, that's all I needed. Thanks, bye!");
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "Call again" }).waitFor({ timeout: 30_000 }).catch(() => {});
  const ending = (await page.locator(".notice-inline, .stage").allInnerTexts()).join(" ");
  check(/said goodbye/i.test(ending), "saying goodbye ends the call on its own");
  check((await page.locator(".line.riley").count()) >= 5, "Riley's goodbye is shown before the call ends");
  check(await page.getByRole("button", { name: "Call again" }).isVisible(), "ending the call offers to call again");
  check(errors.length === 0, `no page errors (${errors.join(" | ")})`);
  await browser.close();
}

// 2. Spoken call with a fake microphone, phone-sized screen
{
  const browser = await launch(["--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${callerWav}%noloop`]);
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
  const errors = watchErrors(page);
  await page.goto(base, { waitUntil: "networkidle" });
  await page.screenshot({ path: `${shots}/mobile-idle.png` });
  await page.getByRole("button", { name: "Call Riley" }).click();
  await page.waitForSelector(".line.caller", { timeout: 40_000 }).catch(() => {});
  // Read what she heard once she has answered: the line can arrive in pieces.
  await riley(page, 2, 45_000).catch(() => {});
  const said = (await page.locator(".line.caller p").allInnerTexts()).join(" ");
  // Speech recognition may spell a word differently; the gist must be there.
  check(/friday|afternoon|cleaning/i.test(said), `Riley heard the spoken question ("${said}")`);
  check((await page.locator(".line.riley").count()) >= 2, "Riley answered out loud");
  await page.screenshot({ path: `${shots}/mobile-call.png` });
  await page.getByRole("button", { name: "End call" }).click();
  check(errors.length === 0, `no page errors (${errors.join(" | ")})`);
  await browser.close();
}

console.log(failures.length ? `\n${failures.length} check(s) failed` : "\nall checks passed");
process.exit(failures.length ? 1 : 0);
