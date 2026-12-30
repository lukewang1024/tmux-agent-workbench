import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const { chromium } = createRequire(resolve('package.json'))('playwright');
const [origin, current, target, executionNode] = process.argv.slice(2);
const browser = await chromium.launch();
const observed = [];
try {
  const pages = await Promise.all([false, true].map(async (mobile) => {
    const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 920 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block' });
    page.setDefaultTimeout(16_000);
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/codex-update') observed.push(request.postDataJSON());
      assert.notEqual(new URL(request.url()).pathname, '/api/prompt');
    });
    await page.goto(origin + '/agents');
    await page.locator('#groups .record-open').first().click();
    const card = page.locator('#codex-update');
    await card.waitFor();
    assert.match(await card.locator('#codex-update-target').textContent(), new RegExp(current + ' → ' + target));
    await card.getByRole('button', { name: 'Install latest' }).waitFor();
    const draft = page.locator('#chat-input');
    await draft.fill(mobile ? 'Untouched mobile draft' : 'Untouched desktop draft');
    return { page, card, draft, mobile };
  }));
  assert.equal(observed.length, 0);
  await Promise.all(pages.map(({ card }) => card.getByRole('button', { name: 'Install latest' }).click()));
  for (const { card, draft, mobile, page } of pages) {
    await page.waitForFunction(() => /^(Installing Codex|Codex \S+ is installed)/u.test(
      document.querySelector('#codex-update-status').textContent), undefined, { timeout: 30_000 });
    await card.getByText(/is installed\. This Agent still runs/).waitFor({ timeout: 600_000 });
    assert.equal(await draft.inputValue(), mobile ? 'Untouched mobile draft' : 'Untouched desktop draft');
    assert.equal(await card.getByRole('button', { name: 'Install latest' }).isHidden(), true);
    await page.close();
  }
  assert.equal(observed.length, 2);
  assert.deepEqual(observed[0], observed[1]);
  assert.equal(observed[0].node, executionNode);
  console.log('Desktop and mobile observed one update for the same pane, and both drafts were preserved.');
} finally {
  await browser.close();
}
