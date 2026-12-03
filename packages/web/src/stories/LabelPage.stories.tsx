/**
 * Label Catalogue Page stories (`/labels/$labelId`, Living Liner §3.4):
 * - DesktopCatalogue (1280px, Light & Dark)
 * - PhoneCatalogue (390px, Light & Dark)
 */
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import type { LabelDetailResponse } from '@tagave/shared';
import { LabelPageView } from '../features/labels/LabelPage';
import type { LabelCatalogueSort } from '../features/labels/useLabels';
import { PlayerBarView } from '../features/player/PlayerBar';
import { PageShell } from '../ui/primitives';
import { COVERS } from './adaptiveCovers';
import { DesktopFrame, OWNER } from './DesktopFrame';

const noop = () => undefined;

const LABEL_DETAIL: LabelDetailResponse = {
  label: {
    id: 'lbl-warp',
    name: 'Warp Records',
    country: 'GB',
    mbid: '46f0f4cd-8aab-4b33-b698-f459faf64190',
    discogsId: 23528,
  },
  albumCount: 42,
  yearFrom: 1989,
  yearTo: 2024,
  formats: [
    { format: 'lossless', count: 38 },
    { format: 'lossy', count: 4 },
  ],
  albums: [
    { id: 'a1', title: 'Artificial Intelligence', artistCredit: 'Various Artists', year: 1992, catalogNumber: 'WARP LP 6', formatSummary: 'FLAC', coverUrl: COVERS.mono.src, releaseDate: '1992-07-06' },
    { id: 'a2', title: 'Incunabula', artistCredit: 'Autechre', year: 1993, catalogNumber: 'WARP LP 17', formatSummary: 'FLAC', coverUrl: COVERS.moody.src, releaseDate: '1993-11-29' },
    { id: 'a3', title: 'Selected Ambient Works Volume II', artistCredit: 'Aphex Twin', year: 1994, catalogNumber: 'WARP LP 21', formatSummary: 'FLAC', coverUrl: COVERS.pastel.src, releaseDate: '1994-03-07' },
    { id: 'a4', title: 'Amber', artistCredit: 'Autechre', year: 1994, catalogNumber: 'WARP LP 25', formatSummary: 'FLAC', coverUrl: COVERS.bright.src, releaseDate: '1994-11-07' },
    { id: 'a5', title: 'Music Has the Right to Children', artistCredit: 'Boards of Canada', year: 1998, catalogNumber: 'WARP LP 55', formatSummary: 'FLAC', coverUrl: COVERS.redblack.src, releaseDate: '1998-04-20' },
    { id: 'a6', title: 'Drukqs', artistCredit: 'Aphex Twin', year: 2001, catalogNumber: 'WARP LP 92', formatSummary: 'FLAC', coverUrl: COVERS.mono.src, releaseDate: '2001-10-22' },
    { id: 'a7', title: 'Cosmogramma', artistCredit: 'Flying Lotus', year: 2010, catalogNumber: 'WARP LP 195', formatSummary: 'MP3', coverUrl: COVERS.moody.src, releaseDate: '2010-05-03' },
  ],
};

function LabelStory() {
  const [sort, setSort] = useState<LabelCatalogueSort>('year');
  const sorted = {
    ...LABEL_DETAIL,
    albums: [...LABEL_DETAIL.albums].sort((a, b) => {
      if (sort === 'catalog') return (a.catalogNumber ?? '').localeCompare(b.catalogNumber ?? '');
      if (sort === 'artist') return a.artistCredit.localeCompare(b.artistCredit);
      return (a.year ?? 0) - (b.year ?? 0);
    }),
  };

  const dock = (
    <PlayerBarView
      title="Roygbiv"
      artist="Boards of Canada"
      album="Music Has the Right to Children"
      coverUrl={COVERS.redblack.src}
      status="paused"
      position={48}
      duration={151}
      volume={0.8}
      canPrevious
      canNext
      empty={false}
      onToggle={noop}
      onPrevious={noop}
      onNext={noop}
      onSeek={noop}
      onVolume={noop}
      onRetry={noop}
      onQueue={noop}
    />
  );

  return (
    <DesktopFrame dock={dock} person={OWNER} pathname="/albums">
      <PageShell title={null} barTitle="Warp Records">
        <LabelPageView data={sorted} sort={sort} onSortChange={setSort} />
      </PageShell>
    </DesktopFrame>
  );
}

const meta = {
  title: 'Pages/Label Catalogue',
  component: LabelStory,
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component: 'Editorial label catalogue page featuring label metadata, compact format distribution hairline with 6px status dots, sort toggle (Year, Catalog #, Artist), and chronological album rows with tabular monospace catalog numbers.',
      },
    },
  },
} satisfies Meta<typeof LabelStory>;

export default meta;
type Story = StoryObj<typeof meta>;

export const DesktopCatalogue: Story = {
  name: 'Desktop 1280',
  tags: ['viewport-1280', 'shot-full'],
};

export const PhoneCatalogue: Story = {
  name: 'Phone 390',
  tags: ['phone', 'shot-full'],
  globals: { viewport: { value: 'phone' } },
};
