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
const mock = (entries, currentId) => `
  window.__sent = [];
  window.messenger = {
    tabs: { query: async () => [{ id: 7 }] },
    runtime: { sendMessage: async (msg) => {
      window.__sent.push(msg);
      if (msg.type === 'context') return { entries: ${JSON.stringify(entries)}, currentId: ${JSON.stringify(currentId)} };
      if (msg.type === 'remove') return ${JSON.stringify(entries)}.filter(e => e.id !== msg.id);
      if (msg.type === 'schedule') return window.__scheduleReply || { ok: false, error: 'mock: not closing' };
    } },
  };`;
const now = new Date(2026, 10, 19, 8, 12);
const entries = [
  { id: 'e1', subject: 'Quarterly numbers', recipients: ['ana@example.org'], sendAt: +new Date(2026, 10, 19, 10, 17), status: 'scheduled' },
  { id: 'e2', subject: 'Re: Kickoff agenda for next week', sendAt: +new Date(2026, 10, 24, 10, 8), status: 'scheduled' },
];
async function open(browser, scheme, list = entries, currentId = null) {
  const ctx = await browser.newContext({ colorScheme: scheme, deviceScaleFactor: 2, viewport: { width: 312, height: 640 }, locale: 'en-GB', timezoneId: 'Europe/Bucharest' });
  const page = await ctx.newPage();
  await page.clock.setFixedTime(now);
  await page.addInitScript(mock(list, currentId));
  await page.goto(URL);
  await page.waitForSelector('#time-today:not(:empty)');
  return { ctx, page };
}
const shot = (page, name) => page.screenshot({ path: `${OUT}/${name}.png`, fullPage: true });

(async () => {
  const browser = await chromium.launch();
  // Screenshots
  for (const scheme of ['light', 'dark']) {
    const { ctx, page } = await open(browser, scheme);
    await shot(page, `p2-${scheme}`);
    await page.click('#opt-pick');
    await page.click('#date-button');
    await page.waitForTimeout(150);
    await shot(page, `p2-${scheme}-calendar`);
    await page.click('#time-input');
    await page.waitForTimeout(150);
    await shot(page, `p2-${scheme}-time`);
    await ctx.close();
  }

  const { ctx, page } = await open(browser, 'light', entries, 'e1');
  const text = s => page.textContent(s);
  console.log('today row :', await text('#opt-today'));
  console.log('tomorrow  :', await text('#opt-tomorrow'));
  assert.strictEqual(await text('#tile-today'), '19');
  assert.strictEqual(await text('#tile-tomorrow'), '20');
  assert.match(await text('#date-today'), /Thu 19 Nov/);
  assert.match(await text('#date-tomorrow'), /Fri 20 Nov/);
  console.log('note      :', await text('#current-note'));

  await page.click('#opt-pick');
  assert.ok(await page.isHidden('#calendar') && await page.isHidden('#time-list'), 'pickers closed initially');
  console.log('date field:', await text('#date-text'), '| time field:', await page.inputValue('#time-input'), '| hint:', await text('#pick-hint'));

  // Calendar: open, click outside -> closes
  await page.click('#date-button');
  assert.ok(await page.isVisible('#calendar'), 'calendar opens');
  console.log('calendar title:', await text('#cal-title'), '| weekday header:', (await page.$$eval('#cal-weekdays th', ths => ths.map(t => t.textContent))).join(''));
  assert.ok(await page.isDisabled('[data-date="2026-11-18"]'), 'past day disabled');
  await page.click('.hint');
  assert.ok(await page.isHidden('#calendar'), 'calendar closes on outside click');
  // Escape closes
  await page.click('#date-button');
  await page.keyboard.press('Escape');
  assert.ok(await page.isHidden('#calendar'), 'calendar closes on Escape');
  // Keyboard: open, ArrowRight x2, Enter selects 22 Nov
  await page.click('#date-button');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  assert.ok(await page.isHidden('#calendar'), 'calendar closes on selection');
  assert.match(await text('#date-text'), /Sun 22 Nov/);
  // Next month + click a day
  await page.click('#date-button');
  await page.click('#cal-next');
  assert.match(await text('#cal-title'), /December 2026/);
  await page.click('[data-date="2026-12-03"]');
  assert.match(await text('#date-text'), /Thu 3 Dec/);

  // Time: open list, click outside -> closes
  await page.click('#time-input');
  assert.ok(await page.isVisible('#time-list'), 'time list opens');
  await page.click('.field-label >> nth=0');
  assert.ok(await page.isHidden('#time-list'), 'time list closes on outside click');
  // Opening the time list closes the calendar
  await page.click('#date-button');
  await page.click('#time-input');
  assert.ok(await page.isHidden('#calendar') && await page.isVisible('#time-list'), 'only one picker open');
  // Pick 14:30 from the list
  await page.click('#time-list li:has-text("14:30")');
  assert.ok(await page.isHidden('#time-list'), 'time list closes on pick');
  assert.strictEqual(await page.inputValue('#time-input'), '14:30');
  // Type an exact time
  await page.fill('#time-input', '9.05');
  await page.keyboard.press('Enter');
  assert.match(await page.inputValue('#time-input'), /^0?9:05$/);
  // Invalid typed time blocks submit
  await page.fill('#time-input', '25:00');
  await page.click('#pick-submit');
  console.log('invalid time hint:', await text('#pick-hint'));
  assert.strictEqual((await page.evaluate(() => window.__sent.filter(m => m.type === 'schedule'))).length, 0);
  await page.fill('#time-input', '16:45');
  await page.uncheck('#pick-random');
  console.log('hint exact:', await text('#pick-hint'));
  await page.click('#pick-submit');
  const sent = await page.evaluate(() => window.__sent.filter(m => m.type === 'schedule'));
  assert.strictEqual(sent.length, 1);
  assert.strictEqual(+new Date(sent[0].sendAt), +new Date(2026, 11, 3, 16, 45), 'exact picked time: ' + new Date(sent[0].sendAt));
  console.log('scheduled ->', new Date(sent[0].sendAt).toString().slice(0, 24));
  await ctx.close();

  // Arrow keys in the time field step through the list
  {
    const { ctx, page } = await open(browser, 'light');
    await page.click('#opt-pick');
    await page.click('#time-input');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    console.log('after 2x ArrowDown:', await page.inputValue('#time-input'), '| hint:', await page.textContent('#pick-hint'));
    assert.strictEqual(await page.inputValue('#time-input'), '10:30');
    await ctx.close();
  }
  console.log('popup v1.1 checks passed');
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
