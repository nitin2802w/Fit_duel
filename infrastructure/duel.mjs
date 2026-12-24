import assert from "node:assert/strict";

export async function checkDuel(browser, origin) {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("websocket", socket => {
    // Vite's local hot-reload channel is the only expected socket.
    if (!socket.url().startsWith(origin.replace("http:", "ws:") + "/?")) errors.push("unexpected socket");
  });
  page.on("request", request => {
    if (page.url().endsWith("/duel.html") && /\/(api|vision|ws)\//.test(request.url())) {
      errors.push("unexpected duel dependency " + request.resourceType());
    }
  });
  const button = (name, owner = page) => owner.getByRole("button", { name, exact: true });
  const player = name => page.getByRole("region", { name, exact: true });
  const hawk = player("Hawk");
  const wolf = player("Wolf");
  const phase = async name => page.locator('[data-phase="' + name + '"]').waitFor();
  const score = async (a, b) => assert.deepEqual(
    await page.locator("[data-score]").allTextContents(), [String(a), String(b)]);
  async function layout() {
    for (const [width, height] of [[360, 740], [768, 1024], [1024, 768], [1440, 900], [740, 360], [320, 450]]) {
      await page.setViewportSize({ width, height });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
        [...document.querySelectorAll("main button, main a")].every(el =>
          el.getBoundingClientRect().right <= innerWidth + 1 && el.getBoundingClientRect().left >= 0)),
      "Duel controls overflow at width " + width);
    }
  }
  try {
    await page.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = () => { throw new Error("Unexpected camera request"); };
    });
    const time = new Date("2026-12-17T12:00:00Z");
    await page.clock.install({ time });
    await page.clock.pauseAt(new Date(+time + 2000));
    await page.goto(origin);
    await button("Duel lab").press("Enter");
    await page.waitForURL(origin + "/duel.html");
    await button("Create room").waitFor();
    await layout();
    await button("Create room").press("Enter");
    const code = page.getByLabel("Wolf’s room code");
    const initial = await code.inputValue();
    await code.fill("INVALID!");
    await code.press("Enter");
    await page.getByRole("alert").waitFor();
    await code.fill(initial);
    await code.press("Enter");
    await phase("preparing");
    for (const seat of [hawk, wolf]) await button("Ready up", seat).press("Enter");
    await phase("countdown");
    assert.equal(await button("+ Add rep", hawk).count(), 0);
    await page.clock.fastForward(3100);
    await phase("live");
    for (const seat of [hawk, wolf]) await button("Hold top", seat).press("Enter");
    await layout();
    await button("+ Add rep", hawk).press("Enter");
    await button("Shallow", wolf).press("Enter");
    await wolf.getByText("Too shallow · no point").waitFor();
    await button("Weak signal", wolf).press("Enter");
    await wolf.getByText("Low confidence · no point").waitFor();
    await score(1, 0);
    await button("Disconnect", hawk).click();
    await button("+ Add rep", wolf).click();
    await page.clock.fastForward(6000);
    await button("Reconnect", hawk).click();
    assert.equal(await button("+ Add rep", hawk).count(), 0);
    await button("Recalibrate", hawk).click();
    await button("+ Add rep", hawk).click();
    await score(2, 1);
    await page.clock.fastForward(54000);
    await phase("settling");
    await page.clock.fastForward(500);
    await phase("final");
    await hawk.getByText("Winner").waitFor();
    await wolf.getByText("Defeat").waitFor();
    await score(2, 1);
    await layout();
    for (const seat of [hawk, wolf]) await button("Rematch", seat).click();
    await phase("preparing");
    await score(0, 0);
    await page.clock.fastForward(15100);
    await phase("void");
    await button("New room").click();
    await button("Watch demo · 5×").click();
    await page.clock.fastForward(5100);
    await hawk.getByText("Offline · last score").waitFor();
    await page.clock.fastForward(9000);
    await phase("final");
    await score(10, 8);
    for (const seat of [hawk, wolf]) await button("Rematch", seat).press("Enter");
    await page.clock.fastForward(1000);
    await phase("preparing");
    assert.equal(await page.locator(".clock time").textContent(), "00:14");
    await button("Exit lab match").click();
    await button("Create room").click();
    await page.clock.fastForward(600100);
    await page.getByRole("alert").waitFor();
    await button("Create room").click();
    await button("Cancel room").click();
    assert.equal((await context.cookies()).length, 0);
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
    await page.getByRole("link", { name: "← Train" }).click();
    await button("Start camera").waitFor();
    assert.deepEqual(errors, []);
    console.log("PASS duel lobby, keyboard, responsive layout, scoring, recovery, result, rematch, demo and expiry");
  } finally {
    await context.close();
  }
}
