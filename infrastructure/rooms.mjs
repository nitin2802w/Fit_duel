import assert from "node:assert/strict";

// Independent cookie jars, the production bundle, real HTTP and database time.
export async function checkRooms(browser, origin) {
  const errors = [];
  const host = await browser.newContext();
  const guest = await browser.newContext({ viewport: { width: 360, height: 780 } });
  const button = (page, name) => page.getByRole("button", { name, exact: true });
  const fit = async page => assert.ok(await page.evaluate(() =>
    document.documentElement.scrollWidth <= innerWidth &&
    [...document.querySelectorAll("main button")].every(el => el.getBoundingClientRect().right <= innerWidth + 1)),
  "Private room layout overflow");

  async function enter(context) {
    const page = await context.newPage();
    page.setDefaultTimeout(7500);
    page.on("pageerror", error => errors.push(error.message));
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.origin !== origin || url.pathname.startsWith("/api/") && url.search) errors.push("Unsafe URL");
    });
    await page.addInitScript(() => {
      navigator.mediaDevices.getUserMedia = () => { throw new Error("Unexpected camera request"); };
      // Check copy and concealment without touching the system clipboard.
      Object.defineProperty(navigator, "clipboard", { value: {
        writeText: async value => { if (value !== document.querySelector("[data-invite]")?.textContent) throw Error(); },
      } });
    });
    await page.goto(origin);
    await button(page, "Private rooms").waitFor();
    await fit(page);
    await button(page, "Private rooms").press("Enter");
    await page.waitForURL(origin + "/rooms.html");
    await button(page, "Continue as guest").click();
    await button(page, "Create room").waitFor();
    await fit(page);
    return page;
  }

  try {
    const [a, b] = await Promise.all([enter(host), enter(guest)]);
    const handles = await Promise.all([a, b].map(p => p.locator(".team-1 small").textContent()));
    assert.notEqual(handles[0], handles[1]);
    await button(a, "Create room").click();
    const old = await a.locator("[data-invite]").textContent();
    await a.reload();
    await button(a, "New code").waitFor();
    assert.equal(await a.locator("[data-invite]").count(), 0);
    await button(a, "New code").click();
    const invite = await a.locator("[data-invite]").textContent();
    assert.ok(invite !== old && invite.length === 8);
    await button(a, "Copy").click();
    await button(a, "Show").waitFor();
    assert.equal(await a.locator("[data-invite]").count(), 0);
    const field = b.getByLabel("Join with a code");
    await field.fill(old);
    await field.press("Enter");
    await b.getByRole("alert").filter({ hasText: "Room unavailable" }).waitFor();
    await field.fill(invite.toLowerCase());
    await button(b, "Join room").click();
    const paired = page => page.getByText("Both players joined", { exact: true }).waitFor();
    await Promise.all([paired(a), paired(b)]);
    await Promise.all([a.reload(), b.reload()]);
    await Promise.all([paired(a), paired(b)]);
    for (const page of [a, b]) {
      assert.deepEqual(await page.locator(".team small").allTextContents(), handles);
      assert.equal(await page.locator("[data-invite]").count(), 0);
      assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
      assert.equal(page.url(), origin + "/rooms.html");
      await fit(page);
    }
    await button(b, "Leave lobby").click();
    await a.getByText("Room closed", { exact: true }).waitFor();
    await button(a, "Back to rooms").click();
    await button(b, "Create room").click();
    await button(b, "Cancel room").click();
    await button(b, "Create room").waitFor();
    // Exercise the actual server deadline without advancing any browser clocks.
    await button(b, "Create room").click();
    await a.getByLabel("Join with a code").fill(await b.locator("[data-invite]").textContent());
    await button(a, "Join room").click();
    await Promise.all([paired(a), paired(b)]);
    await Promise.all([a, b].map(page => page.getByText(/preparation window ended/).waitFor({ timeout: 22000 })));
    assert.deepEqual(errors, []);
    console.log("PASS two independent guest browsers, hidden invites, rotation, seats, reload, leave and timeout");
  } finally {
    await host.close();
    await guest.close();
  }
}
