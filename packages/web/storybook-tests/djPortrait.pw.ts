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
