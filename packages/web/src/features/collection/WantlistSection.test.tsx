/**
 * The wantlist panel: suggestions with Accept / Dismiss, the reason as text
 * (never HTML), the app's 403 or 404 shown on the row, and the wantlist kept
 * in tagave — enriched with clickable album & artist links, quiet 6px status
 * dots, Listen elsewhere, owner-only Lidarr Get, and ghost Remove.
 */
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { WantlistView } from '@tagave/shared';
import { WantlistPanel, decisionError, wantlistStatusOf } from './WantlistSection';

const view: WantlistView = {
  available: true,
  canGetViaLidarr: true,
  suggestions: [{
    id: 's1', linkId: 'l1', service: 'review-gatherer', artist: 'Neu!', title: 'Neu! 75', releaseGroupId: null, rgMbid: null,
    reason: '<img src=x onerror=alert(1)> You rate Neu! highly', score: 8.5, suggestedAt: '2026-10-01T00:00:00.000Z', decision: null, decidedAt: null,
  }, {
    id: 's2', linkId: 'l1', service: 'review-gatherer', artist: 'Can', title: 'Ege Bamyasi', releaseGroupId: null, rgMbid: null,
    reason: 'Decided already', score: null, suggestedAt: '2026-10-01T00:00:00.000Z', decision: 'dismissed', decidedAt: '2026-10-02T00:00:00.000Z',
  }],
  wantlist: [
    {
      id: 'w1', artist: 'Harmonia', title: 'Musik von Harmonia', releaseGroupId: 'rg1', releaseGroupMbid: 'mb1',
      discogsReleaseId: 1, dateAdded: '2026-10-03T00:00:00.000Z', artistId: 'ar1', localAlbumId: 'al1',
      lidarrState: null, lidarrProgress: null, removable: true,
    },
    {
      id: 'w2', artist: 'Nils Frahm', title: 'Clear Language', releaseGroupId: null, releaseGroupMbid: 'mb2',
      discogsReleaseId: null, dateAdded: '2026-10-05T00:00:00.000Z', artistId: 'ar2', localAlbumId: null,
      lidarrState: null, lidarrProgress: null, removable: true,
    },
    {
      id: 'w3', artist: 'Cluster', title: 'Zuckerzeit', releaseGroupId: 'rg3', releaseGroupMbid: 'mb3',
      discogsReleaseId: null, dateAdded: '2026-10-06T00:00:00.000Z', artistId: null, localAlbumId: null,
      lidarrState: 'downloading', lidarrProgress: 45, removable: false,
    },
  ],
};
const noop = () => undefined;

describe('WantlistPanel', () => {
  it('lists undecided suggestions with Accept and Dismiss, and the enriched wantlist', () => {
    const html = renderToStaticMarkup(
      <WantlistPanel view={view} onDecide={noop} onGet={noop} onRemove={noop} listenPlatforms={['qobuz', 'bandcamp']} />,
    );
    expect(html).toContain('Neu! 75');
    expect(html).toContain('From review-gatherer · score 8.5 of 10');
    expect(html).toContain('Accept Neu! 75 by Neu!');
    expect(html).toContain('Dismiss Neu! 75 by Neu!');
    expect(html).not.toContain('Ege Bamyasi');
    // Owned album links to /albums/al1 and artist links to /artists/ar1
    expect(html).toContain('href="/albums/al1"');
    expect(html).toContain('href="/artists/ar1"');
    expect(html).toContain('Owned');
    // Unowned MBID entry gets owner-only Get + Remove
    expect(html).toContain('Get Clear Language from Lidarr');
    expect(html).toContain('Remove Clear Language from wantlist');
    // Downloading entry shows progress and no duplicate Get button
    expect(html).toContain('Downloading 45%');
    expect(html).not.toContain('Get Zuckerzeit from Lidarr');
    expect(html).not.toContain('Remove Zuckerzeit from wantlist');
  });

  it('hides Get when caller cannot request via Lidarr', () => {
    const html = renderToStaticMarkup(
      <WantlistPanel view={{ ...view, canGetViaLidarr: false }} onDecide={noop} onGet={noop} onRemove={noop} />,
    );
    expect(html).not.toContain('Get Clear Language from Lidarr');
  });

  it('maps quiet status dot badges accurately', () => {
    expect(wantlistStatusOf({ localAlbumId: 'a1' })).toEqual({ label: 'Owned', tone: 'ok' });
    expect(wantlistStatusOf({ lidarrState: 'downloading', lidarrProgress: 45 })).toEqual({ label: 'Downloading 45%', tone: 'dew' });
    expect(wantlistStatusOf({ lidarrState: 'wanted' })).toEqual({ label: 'Requested', tone: 'dew' });
    expect(wantlistStatusOf({ lidarrState: 'imported' })).toEqual({ label: 'Monitoring', tone: 'dew' });
    expect(wantlistStatusOf({ lidarrState: 'not_found' })).toEqual({ label: 'Not found', tone: 'warn' });
    expect(wantlistStatusOf({ lidarrState: null })).toBeNull();
  });

  it('sets the other app’s reason as text, never as HTML', () => {
    const html = renderToStaticMarkup(<WantlistPanel view={view} onDecide={noop} />);
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('shows the app’s 403 or 404 on the row', () => {
    const e403 = decisionError({ status: 502, detail: 'review-gatherer refused the decision (403): this connection may not send decisions.' });
    const e404 = decisionError({ status: 502, detail: 'review-gatherer no longer has this suggestion (404). It will drop off at the next sync.' });
    expect(renderToStaticMarkup(<WantlistPanel view={view} errors={{ s1: e403 }} onDecide={noop} />)).toContain('refused the decision (403)');
    const html = renderToStaticMarkup(<WantlistPanel view={view} errors={{ s1: e404 }} onDecide={noop} />);
    expect(html).toContain('role="alert"');
    expect(html).toContain('no longer has this suggestion (404)');
    expect(decisionError(null)).toBe('The decision did not go through. Try again.');
  });

  it('with Music Connections off there are no suggestions, only the wantlist', () => {
    const html = renderToStaticMarkup(<WantlistPanel view={{ ...view, available: false }} onDecide={noop} />);
    expect(html).not.toContain('>Suggestions<');
    expect(html).toContain('Musik von Harmonia');
  });
});
