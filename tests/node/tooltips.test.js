const { chromium } = require('playwright');
const assert = require('assert');
const path = require('path');
const fs = require('fs');
// The page runs in Europe/Bucharest; build the expected dates in the same zone.
process.env.TZ = 'Europe/Bucharest';
const ADDON = path.resolve(__dirname, '..', '..');
const OUT = path.join(process.env.TEST_HOME || '/var/tmp/schedule-send-tests', 'runs', 'screenshots');
fs.mkdirSync(OUT, { recursive: true });
const URL = 'file://' + path.join(ADDON, 'popup', 'popup.html');
const mock = (entries, settings) => `
  window.__sent = []; window.__saved = null;
  window.messenger = {
    tabs: { query: async () => [{ id: 7 }] },
    storage: { local: {
      get: async () => (${JSON.stringify(settings)} ? { settings: ${JSON.stringify(settings)} } : {}),
      set: async o => { window.__saved = o; },
    } },
    runtime: { sendMessage: async (msg) => {
      window.__sent.push(msg);
      if (msg.type === 'context') return { entries: ${JSON.stringify(entries)}, currentId: null };
      if (msg.type === 'schedule') return { ok: false, error: 'mock' };
    } },
  };`;
const entries = [
  { id: 'e1', subject: 'Quarterly numbers', recipients: ['ana@example.org'], sendAt: +new Date(2026, 10, 24, 10, 17), status: 'scheduled' },
];
async function open(browser, { time, settings = null, scheme = 'light', list = entries }) {
  const ctx = await browser.newContext({ colorScheme: scheme, deviceScaleFactor: 2, viewport: { width: 312, height: 600 }, locale: 'en-GB', timezoneId: 'Europe/Bucharest' });
  const page = await ctx.newPage();
  await page.clock.install({ time });
  await page.addInitScript(mock(list, settings));
  await page.goto(URL);
  await page.waitForSelector('#time-today:not(:empty)');
  return { ctx, page };
}
const tipText = page => page.textContent('#tip');
const tipVisible = page => page.isVisible('#tip');

(async () => {
  const browser = await chromium.launch();

  // Morning: tooltip explains the 10:00–10:30 window
  {
    const { ctx, page } = await open(browser, { time: new Date(2026, 10, 19, 8, 12) });
    await page.hover('#opt-today');
    await page.clock.runFor(300);
    assert.ok(!(await tipVisible(page)), 'no tooltip before the delay');
    await page.clock.runFor(600);
    assert.ok(await tipVisible(page), 'tooltip after hovering');
    const t = await tipText(page);
    console.log('TODAY (morning) tip:\n  ' + t.replace(/\n/g, '\n  '));
    assert.match(t, /random time between 10:00 and 10:30/);
    assert.match(t, /look like you sent it yourself/);
    await page.screenshot({ path: `${OUT}/tip-today.png`, fullPage: true });
    await page.mouse.move(150, 590);
    assert.ok(!(await tipVisible(page)), 'tooltip hides when the pointer leaves');
    await page.hover('#opt-tomorrow');
    await page.clock.runFor(900);
    console.log('TOMORROW tip:\n  ' + (await tipText(page)).replace(/\n/g, '\n  '));
    assert.strictEqual(await page.$('#scheduled-list'), null, 'no scheduled list in the popup any more');
    // Keyboard focus also shows it
    await page.mouse.move(150, 590);
    await page.keyboard.press('Tab');
    await page.clock.runFor(900);
    assert.ok(await tipVisible(page), 'tooltip on keyboard focus');
    await ctx.close();
  }

  // Afternoon: explains the "2 hours after the current hour" rule
  {
    const { ctx, page } = await open(browser, { time: new Date(2026, 10, 19, 14, 47) });
    await page.hover('#opt-today');
    await page.clock.runFor(900);
    const t = await tipText(page);
    console.log('TODAY (afternoon) tip:\n  ' + t.replace(/\n/g, '\n  '));
    assert.match(t, /between 16:00 and 16:30/);
    assert.match(t, /window has passed, so it goes 2 hours after the start of the current hour/);
    await ctx.close();
  }

  // Settings: choose a date format, it's saved and used everywhere
  {
    const { ctx, page } = await open(browser, { time: new Date(2026, 10, 19, 8, 12) });
    assert.ok(await page.isHidden('#settings') && await page.isHidden('#settings-toggle'), 'settings only inside Pick date & time');
    await page.click('#opt-pick');
    const row = await page.$$eval('.actions > button', bs => bs.map(b => [b.id, Math.round(b.getBoundingClientRect().left)]));
    console.log('actions row:', JSON.stringify(row));
    assert.ok(row[0][0] === 'settings-toggle' && row[1][0] === 'pick-submit' && row[0][1] < row[1][1], 'Settings sits left of Schedule');
    await page.click('#settings-toggle');
    const labels = await page.$$eval('#format-options label', ls => ls.map(l => l.textContent));
    console.log('button:', (await page.textContent('#settings-toggle')).trim(), '| legends:', await page.$$eval('legend', ls => ls.map(l => l.textContent).join(' ')), '| time choices:', await page.$$eval('#time-format-options label', ls => ls.map(l => l.textContent).join(' | ')));
    console.log('format choices:', labels.join(' | '));
    assert.strictEqual(labels.length, 6); assert.ok(!labels.some(l => /Automatic/.test(l)));
    await page.screenshot({ path: `${OUT}/settings.png`, fullPage: true });
    await page.check('input[value="dd.mm.yyyy"]');
    const saved = await page.evaluate(() => window.__saved);
    assert.deepStrictEqual(saved, { settings: { dateFormat: 'dd.mm.yyyy' } });
    console.log('rows now:', await page.textContent('#date-today'), '|', await page.textContent('#date-tomorrow'), '');
    assert.strictEqual(await page.textContent('#date-tomorrow'), 'Fri 20.11.2026');
    await page.check('input[value="12h"]');
    console.log('after AM/PM:', await page.textContent('#time-today'), '|', await page.inputValue('#time-input'), '| saved:', JSON.stringify(await page.evaluate(() => window.__saved)));
    assert.match(await page.inputValue('#time-input'), /^10:00 AM$/);
    assert.match(await page.textContent('#time-today'), /(AM|PM)$/);
    await page.check('input[value="24h"]');
    assert.strictEqual(await page.inputValue('#time-input'), '10:00');
    assert.strictEqual(await page.textContent('#date-text'), 'Fri 20.11.2026');
    await page.click('#opt-pick');
    assert.ok(await page.isHidden('#settings'), 'closing the picker closes Settings');
    await page.click('#opt-pick');
    assert.ok(await page.isHidden('#settings'), 'opens clean next time');
    await ctx.close();
  }

  // Saved setting applies on open; picked time shown == time scheduled
  {
    const { ctx, page } = await open(browser, { time: new Date(2026, 10, 19, 8, 12), settings: { dateFormat: 'yyyy-mm-dd' }, scheme: 'dark' });
    assert.strictEqual(await page.textContent('#date-tomorrow'), 'Fri 2026-11-20');
    await page.click('#opt-pick');
    await page.click('#date-button');
    await page.click('[data-date="2026-11-26"]');
    const hint = await page.textContent('#pick-hint');
    console.log('hint:', hint);
    await page.hover('#pick-hint');
    await page.clock.runFor(900);
    console.log('HINT tip:\n  ' + (await tipText(page)).replace(/\n/g, '\n  '));
    await page.screenshot({ path: `${OUT}/tip-hint-dark.png`, fullPage: true });
    await page.click('#pick-submit');
    const sent = await page.evaluate(() => window.__sent.filter(m => m.type === 'schedule'));
    const at = new Date(sent[0].sendAt);
    const shown = at.toLocaleTimeString('en-GB', { hour: 'numeric', minute: '2-digit' });
    console.log('scheduled ->', at.toString().slice(0, 24), '| shown time in hint:', shown);
    assert.ok(hint.includes(`at ${shown} `), 'the hint shows the exact time that gets scheduled');
    assert.ok(at >= new Date(2026, 10, 26, 10, 0) && at < new Date(2026, 10, 26, 10, 30));
    await ctx.close();
  }
  console.log('popup 1.2 checks passed');
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
