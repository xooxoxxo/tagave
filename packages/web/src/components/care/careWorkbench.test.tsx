/**
 * Unit tests for Library Care drilldown rail, CareSplitPane keyboard navigation
 * (J/K/ArrowDown/ArrowUp), mobile view-switcher & List->Detail stack, and
 * concise gap/task copy (§5).
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { CareRail } from './CareRail';
import { CareViewSwitcher } from './CareShell';
import { CareDetailPane, CareQueueRow, CareSplitPane, handleCareListKey } from './CareSplitPane';
import { isCarePath } from '../DrilldownRail';
import { careNavGroups } from '../../pages/workTabs';
import { gapShortLine, taskShortAction } from '../../utils/gapTasks';

// Minimal router Link mock so renderToStaticMarkup renders CareRail cleanly outside RouterProvider
vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children, className, ...rest }: { to: string; children?: React.ReactNode; className?: string; [k: string]: unknown }) =>
    createElement('a', { href: to, className, ...rest }, children),
}));

const GROUPS = careNavGroups({
  owner: true,
  editor: true,
  lidarrOn: true,
  autotaggerOn: true,
  counts: { queue: 42, attention: 12, identify: 98, tasks: 5, inbox: 3 },
});

describe('isCarePath', () => {
  it('matches /work and /plans routes without matching browse or settings', () => {
    expect(isCarePath('/work')).toBe(true);
    expect(isCarePath('/plans')).toBe(true);
    expect(isCarePath('/plans/plan-123')).toBe(true);
    expect(isCarePath('/albums')).toBe(false);
    expect(isCarePath('/settings/account')).toBe(false);
  });
});

describe('CareRail and mobile CareViewSwitcher', () => {
  it('renders grouped Triage, Automation, and Files & jobs navigation with active item and counts', () => {
    const html = renderToStaticMarkup(
      createElement(CareRail, {
        variant: 'rail',
        groups: GROUPS,
        current: 'attention',
        returnTo: { pathname: '/albums' },
      }),
    );
    expect(html).toContain('Back to tagave');
    expect(html).toContain('href="/albums"');
    expect(html).toContain('Library care');
    expect(html).toContain('>Triage<');
    expect(html).toContain('>Automation<');
    expect(html).toContain('>Files &amp; jobs<');
    expect(html).toContain('Resolve gaps');
    expect(html).toContain('>12<');
    expect(html).toContain('Tag changes');
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
  });

  it('renders the <=900px view-switcher trigger with active view name and count', () => {
    const html = renderToStaticMarkup(
      createElement(CareViewSwitcher, {
        groups: GROUPS,
        current: 'attention',
        activeLabel: 'Resolve gaps',
        activeCount: 12,
      }),
    );
    expect(html).toContain('Resolve gaps');
    expect(html).toContain('(12)');
    expect(html).toContain('aria-haspopup="dialog"');
  });
});

describe('CareSplitPane J/K keyboard navigation', () => {
  const ids = ['a', 'b', 'c'];
  const key = (k: string, extra: Partial<KeyboardEvent> = {}) => ({
    key: k,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    defaultPrevented: false,
    target: null,
    preventDefault: vi.fn(),
    ...extra,
  });

  it('steps forward with J and ArrowDown, clamping at the end', () => {
    const e1 = key('j');
    expect(handleCareListKey(e1, ids, 'a')).toBe('b');
    expect(e1.preventDefault).toHaveBeenCalled();

    const e2 = key('ArrowDown');
    expect(handleCareListKey(e2, ids, 'b')).toBe('c');

    const e3 = key('J');
    expect(handleCareListKey(e3, ids, 'c')).toBe('c');
  });

  it('steps backward with K and ArrowUp, clamping at the start', () => {
    const e1 = key('k');
    expect(handleCareListKey(e1, ids, 'c')).toBe('b');
    expect(e1.preventDefault).toHaveBeenCalled();

    const e2 = key('ArrowUp');
    expect(handleCareListKey(e2, ids, 'b')).toBe('a');

    const e3 = key('K');
    expect(handleCareListKey(e3, ids, 'a')).toBe('a');
  });

  it('ignores navigation while typing in an input, textarea, select, or open dialog', () => {
    const inputTarget = { tagName: 'INPUT', isContentEditable: false } as unknown as EventTarget;
    const textareaTarget = { tagName: 'TEXTAREA', isContentEditable: false } as unknown as EventTarget;
    const selectTarget = { tagName: 'SELECT', isContentEditable: false } as unknown as EventTarget;
    expect(handleCareListKey(key('j', { target: inputTarget }), ids, 'a')).toBeNull();
    expect(handleCareListKey(key('k', { target: textareaTarget }), ids, 'b')).toBeNull();
    expect(handleCareListKey(key('ArrowDown', { target: selectTarget }), ids, 'a')).toBeNull();
    expect(handleCareListKey(key('j'), ids, 'a', true)).toBeNull();
    expect(handleCareListKey(key('j', { metaKey: true }), ids, 'a')).toBeNull();
  });
});

describe('CareSplitPane mobile stack & markup', () => {
  const sample = [
    { id: 'g1', title: 'OK Computer', artist: 'Radiohead', detail: 'Missing 2 of 12 tracks' },
    { id: 'g2', title: 'Selected Ambient Works 85–92', artist: 'Aphex Twin', detail: 'Whole album in one file · 13 tracks' },
  ];

  it('renders buttonless 2-line rows, detail pane, and mobile List -> Detail back bar', () => {
    const closedHtml = renderToStaticMarkup(
      <CareSplitPane
        items={sample}
        getId={(i) => i.id}
        selectedId="g1"
        onSelect={() => undefined}
        mobileBackLabel="Resolve gaps"
        renderRow={(i, { selected, open }) => (
          <CareQueueRow itemId={i.id} selected={selected} onSelect={open} primary={`${i.artist} · ${i.title}`} secondary={i.detail} />
        )}
        renderDetail={(i) => (
          <CareDetailPane title={i.title} subtitle={i.artist} meta={i.detail} />
        )}
      />,
    );
    expect(closedHtml).toContain('data-mobile-detail="closed"');
    expect(closedHtml).toContain('data-care-mobile-back=""');
    expect(closedHtml).toContain('Radiohead · OK Computer');
    expect(closedHtml).toContain('Missing 2 of 12 tracks');

    const openHtml = renderToStaticMarkup(
      <CareSplitPane
        items={sample}
        getId={(i) => i.id}
        selectedId="g2"
        onSelect={() => undefined}
        mobileBackLabel="Resolve gaps"
        initialMobileDetail
        renderRow={(i, { selected, open }) => (
          <CareQueueRow itemId={i.id} selected={selected} onSelect={open} primary={`${i.artist} · ${i.title}`} secondary={i.detail} />
        )}
        renderDetail={(i) => (
          <CareDetailPane title={i.title} subtitle={i.artist} meta={i.detail} />
        )}
      />,
    );
    expect(openHtml).toContain('data-mobile-detail="open"');
    expect(openHtml).toContain('Selected Ambient Works 85–92');
  });
});

describe('concise Care copy (gapShortLine & taskShortAction)', () => {
  it('formats concise queue strings without verbose prose', () => {
    expect(gapShortLine({ kind: 'incomplete_album', details: { have: 10, want: 12, missing: [{}, {}] } })).toBe('Missing 2 of 12 tracks');
    expect(gapShortLine({ kind: 'duplicate', details: { count: 2 } })).toBe('2 copies');
    expect(gapShortLine({ kind: 'one_file_album', details: { tracks: 13, fileMs: 4_473_000 } })).toBe('Whole album in one file · 13 tracks · 1:14:33');
    expect(taskShortAction({ kind: 'incomplete_album', details: { have: 8, want: 12, missing: [{}, {}, {}, {}] } })).toBe('Add 4 missing tracks');
    expect(taskShortAction({ kind: 'one_file_album', details: { tracks: 13 } })).toBe('Split into 13 tracks');
    expect(taskShortAction({ kind: 'quality', flag: 'noCover', details: { flags: { noCover: true } } })).toBe('Add cover art');
  });
});
