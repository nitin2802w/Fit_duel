import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { checkDuel } from "./duel.mjs";
import { checkRooms } from "./rooms.mjs";
import { createServer } from "../ai/node_modules/vite/dist/node/index.js";

async function checkGuests(browser, origin) {
  const a = await browser.newContext();
  const b = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const errors = [];
  async function checkPage(context) {
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(origin);
    await page.locator('#guest-toggle[data-active="false"]').waitFor();
    assert.equal((await context.cookies()).length, 0);
    await page.locator("#guest-toggle").click();
    await page.getByRole("button", { name: "Continue as guest" }).click();
    await page.locator('#guest-toggle[data-active="true"]').waitFor();
    assert.equal(await page.locator("#guest-activity").textContent(), "No active duel");
    const name = await page.locator("#guest-title").textContent();
    assert.match(name, /^guest_[0-9a-f]{10}$/);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.equal(await page.locator("video").evaluate(video => video.srcObject), null);
    const cookies = await context.cookies();
    assert.equal(cookies.length, 1);
    assert.ok(cookies[0].httpOnly && cookies[0].sameSite === "Lax");
    const keptPrivate = await page.evaluate(async () => {
      const me = await (await fetch("/api/v1/me")).json();
      const storage = JSON.stringify([localStorage, sessionStorage]);
      return !document.cookie && !storage.includes(me.csrfToken) && !storage.includes(me.user.id);
    });
    assert.ok(keptPrivate);
    await page.reload();
    await page.locator('#guest-toggle[data-active="true"]').waitFor();
    assert.equal(await page.locator("#guest-label").textContent(), name);
    return { page, name };
  }
  try {
    const [first, second] = await Promise.all([checkPage(a), checkPage(b)]);
    assert.notEqual(first.name, second.name);
    const tab = await a.newPage();
    await tab.goto(origin);
    await tab.locator('#guest-toggle[data-active="true"]').waitFor();
    assert.equal(await tab.locator("#guest-label").textContent(), first.name);
    // Advance only the browser's clock beyond the client-side renewal throttle.
    await first.page.clock.setFixedTime(new Date(Date.now() + 70000));
    const renewal = first.page.waitForResponse(response => response.url() === origin + "/api/v1/auth/touch");
    await first.page.locator("#guest-toggle").click();
    assert.equal((await renewal).status(), 200);
    await first.page.getByRole("button", { name: "Sign out" }).click();
    await first.page.locator('#guest-toggle[data-active="false"]').waitFor();
    await tab.locator('#guest-toggle[data-active="false"]').waitFor();
    assert.equal((await a.cookies()).length, 0);
    await first.page.reload();
    await first.page.locator('#guest-toggle[data-active="false"]').waitFor();
    await second.page.reload();
    await second.page.locator('#guest-toggle[data-active="true"]').waitFor();
    assert.equal(await second.page.locator("#guest-label").textContent(), second.name);
    assert.deepEqual(errors, []);
    console.log("PASS guest opt-in, desktop and mobile, refresh, multi-tab logout and isolation");
  } finally {
    await a.close();
    await b.close();
  }
}

const app = await createServer({
  root: fileURLToPath(new URL("../ai/", import.meta.url)),
  server: { host: "127.0.0.1", port: 0, strictPort: false },
  logLevel: "error",
});
let browser;
try {
  await app.listen();
  const base = "http://127.0.0.1:" + app.httpServer.address().port;
  browser = await chromium.launch({
    channel: "chrome", headless: true,
    args: ["--use-fake-device-for-media-stream", "--disable-background-networking", "--enable-unsafe-swiftshader"],
  });
  const platform = process.env.FITDUEL_TEST_ORIGIN;
  await checkDuel(browser, base);
  if (platform) {
    assert.match(platform, /^http:\/\/127\.0\.0\.1:\d+$/);
    await checkDuel(browser, platform);
    await checkGuests(browser, platform);
    await checkRooms(browser, platform);
  }
  for (const fixture of ["smoke", "solo-flow"]) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    if (platform) {
      await page.goto(platform);
      await page.locator("#start").waitFor();
      assert.equal(await page.locator("video").evaluate(video => video.srcObject), null);
      const ready = await page.evaluate(async () => (await fetch("/api/v1/health/ready")).json());
      assert.equal(ready.status, "ready");
    }
    await page.goto(base + "/tests/" + fixture + ".html");
    await page.waitForFunction(() => /^(PASS|FAIL)/.test(document.querySelector("#status").textContent),
      undefined, { timeout: 60000 });
    const status = await page.locator("#status").textContent();
    assert.match(status, /^PASS/);
    assert.deepEqual(errors, []);
    console.log(status);
    await context.close();
  }
} finally {
  await browser?.close();
  await app.close();
}
