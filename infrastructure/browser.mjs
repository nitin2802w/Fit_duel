import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { createServer } from "../ai/node_modules/vite/dist/node/index.js";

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
  if (platform) assert.match(platform, /^http:\/\/127\.0\.0\.1:\d+$/);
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
