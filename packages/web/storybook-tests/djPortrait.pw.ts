/**
 * The phone DJ view (DjPortraitLayout) at 390 × 844: no sideways scroll,
 * a crossfader at least 44px tall, and the sheet: closed at first, Enter
 * on the handle opens it, Escape closes it, focus goes back to the handle.
 */
import { expect, test } from '@playwright/test';
import { openStory, type Theme } from './stories';

const STORIES = ['components-dj--phone-sheet-closed', 'components-dj--phone-sheet-eq', 'components-dj--phone-sheet-mixes-well'];

test.use({ viewport: { width: 390, height: 844 } });

for (const theme of ['light', 'dark'] as Theme[]) {
  for (const id of STORIES) {
    test(`${id} · ${theme}: no sideways scroll`, async ({ page }) => {
      await openStory(page, id, theme);
      await expect(page.locator('[data-layout="portrait"]')).toBeVisible();
      const width = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(width).toBe(390);
    });
  }
}

test('the crossfader has a 44px hit area', async ({ page }) => {
  await openStory(page, 'components-dj--phone-sheet-closed', 'light');
  const box = await page.getByRole('slider', { name: 'Crossfader' }).boundingBox();
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
});

test('the sheet opens with Enter, closes with Escape, focus back on the handle', async ({ page }) => {
  await openStory(page, 'components-dj--phone-sheet-closed', 'light');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const handle = page.getByRole('button', { name: 'EQ and mixes well' });
  await expect(handle).toHaveAttribute('aria-expanded', 'false');
  await handle.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('tab', { name: 'EQ' })).toHaveAttribute('aria-selected', 'true');
  await expect(dialog.getByRole('slider', { name: 'Deck A low' })).toBeVisible();
  // the page behind a modal sheet is hidden from assistive technology: find the handle by its label
  await expect(page.locator('button[aria-label="EQ and mixes well"]')).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(handle).toBeFocused();
});

test('Mixes well opens on its tab with the heard track as its heading', async ({ page }) => {
  await openStory(page, 'components-dj--phone-sheet-closed', 'light');
  await page.getByRole('button', { name: /^Mixes well/ }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('tab', { name: /Mixes well/ })).toHaveAttribute('aria-selected', 'true');
  await expect(dialog.getByText('With Grid One · 8A · 120 BPM')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Load deck B: Harbour Line' })).toBeVisible();
});

test('focus goes back to the control that opened the sheet', async ({ page }) => {
  await openStory(page, 'components-dj--phone-sheet-closed', 'light');
  const mixes = page.getByRole('button', { name: /^Mixes well/ });
  await mixes.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(mixes).toBeFocused();
});

test('the sheet bar publishes its height as --dj-sheet-h', async ({ page }) => {
  await openStory(page, 'components-dj--phone-sheet-closed', 'light');
  const [value, height] = await page.evaluate(() => [
    document.documentElement.style.getPropertyValue('--dj-sheet-h'),
    document.querySelector('[data-layout="portrait"] button[aria-label="EQ and mixes well"]')!.parentElement!.getBoundingClientRect().height,
  ] as const);
  expect(parseFloat(value)).toBeCloseTo(height, 0);
  expect(height).toBeGreaterThan(60);
});

test.describe('a touch screen', () => {
  test.use({ hasTouch: true, isMobile: true });

  /** Every control: the point 19px from its centre each way still hits it (a 40px target, ::before included). */
  async function small(page: import('@playwright/test').Page, scope: string): Promise<string[]> {
    return page.evaluate((scope) => {
      const out: string[] = [];
      for (const root of document.querySelectorAll(scope)) {
        for (const el of root.querySelectorAll<HTMLElement>('button, [role="slider"], [role="tab"], a[href]')) {
          const r = el.getBoundingClientRect();
          // visually hidden controls (the sheet's screen-reader Close) are not touch targets
          if (r.width <= 1 || getComputedStyle(el).visibility === 'hidden') continue;
          el.scrollIntoView({ block: 'center' });
          const r2 = el.getBoundingClientRect();
          const x = r2.left + r2.width / 2;
          const y = r2.top + r2.height / 2;
          const pts = [[x, y - 19], [x, y + 19], [x - 19, y], [x + 19, y]];
          const miss = pts.filter(([px, py]) => { const hit = document.elementFromPoint(px!, py!); return !hit || !(hit === el || el.contains(hit)); });
          if (miss.length) out.push(`${el.getAttribute('aria-label') ?? el.textContent?.trim()} (${Math.round(r2.width)}×${Math.round(r2.height)})`);
        }
      }
      return out;
    }, scope);
  }

  test('every control of the phone layout is a 40px target', async ({ page }) => {
    await openStory(page, 'components-dj--phone-sheet-closed', 'light');
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    expect(await small(page, '[data-layout="portrait"] section, [data-layout="portrait"] > div')).toEqual([]);
  });

  test('every control of the sheet is a 40px target', async ({ page }) => {
    for (const id of ['components-dj--phone-sheet-eq', 'components-dj--phone-sheet-mixes-well']) {
      await openStory(page, id, 'light');
      await expect(page.getByRole('dialog')).toBeVisible();
      await page.waitForTimeout(500);
      expect(await small(page, '[role="dialog"]'), id).toEqual([]);
    }
  });
});
