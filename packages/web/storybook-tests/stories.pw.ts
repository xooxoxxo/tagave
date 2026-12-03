import { existsSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { openStory, stories, type StoryEntry, type Theme } from './stories';

const wanted = process.env.STORYBOOK_VISUAL === '1' || (process.platform === 'linux' && process.env.STORYBOOK_VISUAL !== '0');
// Until baselines are committed (they are rendered in CI, see DESIGN.md), the
// comparison is skipped rather than failing on every story.
const haveBaselines = existsSync(new URL('./__screenshots__/', import.meta.url));
/** Screenshots are taken when wanted and there is something to compare with, or when updating
 *  (read in the test: workers do not see the runner's --update-snapshots flag in argv). */
const visualOn = () => {
  const mode = test.info().config.updateSnapshots;
  return wanted && (haveBaselines || mode === 'all' || mode === 'changed');
};

test.use({ deviceScaleFactor: 2, viewport: { width: 960, height: 640 } });

/** A story of a whole desktop window (the app's frame): tagged with its size, shot as the viewport. */
const DESKTOP: Array<[tag: string, width: number, height: number]> = [['viewport-1440', 1440, 900], ['viewport-1280', 1280, 900], ['viewport-1024', 1024, 700], ['viewport-1000', 1000, 620], ['viewport-820', 820, 900]];

/**
 * A page taller than the window is shot with the window grown to the page,
 * never with fullPage. A fullPage capture re-rasters the page beyond the
 * window, and text on a half pixel (the label of a 48px button under a
 * fractional-height paragraph) came out one pixel higher or lower from one
 * capture to the next: Reviews · empty failed about one run in five
 * (2026-10-27). Laid out once at its full height, every capture is the same.
 *
 * A page whose layout follows the window's height (centred in 100vh) would
 * move when the window grows: the window goes back and it keeps fullPage.
 * Returns whether the screenshot still needs fullPage.
 */
async function fitWindowToPage(page: Page): Promise<boolean> {
  const size = page.viewportSize() ?? { width: 960, height: 640 };
  const layout = () => page.evaluate(() => {
    const root = document.querySelector('#storybook-root')?.getBoundingClientRect();
    return { full: Math.ceil(document.documentElement.scrollHeight), root: root ? `${root.x},${root.y},${root.width},${root.height}` : '' };
  });
  const settle = async () => {
    // the resize lays the page out again: let it, and anything that observes it, settle
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    await page.waitForTimeout(150);
  };
  const before = await layout();
  if (before.full <= size.height) return false;
  await page.setViewportSize({ width: size.width, height: before.full });
  await settle();
  const after = await layout();
  if (after.full === before.full && after.root === before.root) return false;
  await page.setViewportSize(size);
  await settle();
  return true;
}

/** The screenshot comes first: axe scrolls nodes into view, which closes an open menu. */
async function screenshot(page: Page, story: StoryEntry, theme: Theme) {
  const name = `${story.id}--${theme}.png`;
  if (story.tags.includes('shot-viewport') || story.tags.includes('phone') || DESKTOP.some(([tag]) => story.tags.includes(tag))) {
    // shot-full: the whole page, for a story taller than the phone's screen (a whole tab)
    const fullPage = story.tags.includes('shot-full') && await fitWindowToPage(page);
    await expect(page).toHaveScreenshot(name, { fullPage });
    return;
  }
  const fullPage = await fitWindowToPage(page);
  const box = await page.locator('#storybook-root').boundingBox();
  if (!box) throw new Error(`no root box for ${story.id}`);
  const pad = story.tags.includes('shot-padded') ? 88 : 8;
  const x = Math.max(0, Math.floor(box.x - pad));
  const y = Math.max(0, Math.floor(box.y - pad));
  const clip = { x, y, width: Math.ceil(box.width + 2 * pad), height: Math.ceil(box.height + 2 * pad) };
  await expect(page).toHaveScreenshot(name, { clip, fullPage });
}

for (const story of stories()) {
  for (const theme of ['light', 'dark'] as Theme[]) {
    test(`${story.id} · ${theme}`, async ({ page }) => {
      if (story.tags.includes('phone')) await page.setViewportSize({ width: 390, height: 700 });
      else if (story.tags.includes('shot-viewport')) await page.setViewportSize({ width: 720, height: 600 });
      const desktop = DESKTOP.find(([tag]) => story.tags.includes(tag));
      if (desktop) await page.setViewportSize({ width: desktop[1], height: desktop[2] });
      await openStory(page, story.id, theme);

      if (visualOn() && !story.tags.includes('no-shot')) await screenshot(page, story, theme);

      // a11y: WCAG 2.x A and AA on the whole document (dialogs and menus render outside the root)
      const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
      const violations = axe.violations.map((v) => `${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(' ')).join(', ')})`);
      expect(violations, `axe violations in ${story.id} (${theme})`).toEqual([]);
      expect(axe.passes.length, 'axe ran').toBeGreaterThan(0);
    });
  }
}
