/**
 * Integrity Lab parts (Track 4 §4.1, PR 3B; owner's pick: §5 row 3,
 * Direction A): the monochrome spectrogram with its dew cutoff hairline and
 * stacked spectrum comparison, the Duplicate Quality Advisor, and the quiet
 * DR14 / AccurateRip marks. The full Resolve gaps frames live under
 * Library care/Shell.
 */
import type { Meta, StoryObj } from '@storybook/react-vite';
import type { ReactNode } from 'react';
import { DuplicateAdvisor } from '../features/care/integrity/DuplicateAdvisor';
import { IntegrityBadges } from '../features/care/integrity/IntegrityBadges';
import { IntegrityPane } from '../features/care/integrity/IntegrityPane';
import { SpectrogramPreview } from '../features/care/integrity/SpectrogramPreview';
import { advisorCopy, recommendCopy } from '../features/care/integrity/integrityModel';
import { DUPLICATE_A, DUPLICATE_B, SUSPECT_ALBUM } from './integrityFixtures';
import { SPECTROGRAM_SUSPECT_SRC } from './spectrogramFixture';

const Pane = ({ children, width = 640 }: { children: ReactNode; width?: number }) => (
  <div style={{ width, maxWidth: '100%', boxSizing: 'border-box', padding: 24, background: 'var(--surface)' }}>{children}</div>
);

const A = advisorCopy('A', DUPLICATE_A);
const B = advisorCopy('B', DUPLICATE_B);

const meta = {
  title: 'Library care/Integrity Lab',
  parameters: {
    docs: {
      description: {
        component: 'The Integrity Lab inside Library care. SpectrogramPreview shows a likely transcode: the stored mini spectrogram (porcelain in light, slate in dark), labelled 16 and 20 kHz guides, the measured cutoff as one dew hairline, and a stacked comparison against lossless and the usual encoders. DuplicateAdvisor stacks two copies spec by spec with a deterministic recommendation. IntegrityBadges are the quiet DR14 / AccurateRip marks of the editions popover and the Maintenance inspector; nothing renders before a copy was measured.',
      },
    },
  },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

export const Spectrogram: Story = {
  name: 'Spectrogram · likely transcode',
  render: () => (
    <Pane>
      <SpectrogramPreview src={SPECTROGRAM_SUSPECT_SRC} sampleRate={44_100} cutoffHz={16_100} confidence={0.92} trackLabel="02 · Archangel" />
    </Pane>
  ),
};

export const SpectrogramNoPicture: Story = {
  name: 'Spectrogram · no picture stored',
  render: () => (
    <Pane>
      <SpectrogramPreview src={null} sampleRate={44_100} cutoffHz={16_100} confidence={0.88} trackLabel="05 · Endorphin" />
    </Pane>
  ),
};

export const TranscodePane: Story = {
  name: 'Pane · likely transcodes',
  render: () => (
    <Pane width={720}>
      <IntegrityPane flag="suspect_transcode" data={SUSPECT_ALBUM} spectrogramSrc={() => SPECTROGRAM_SUSPECT_SRC} />
    </Pane>
  ),
};

export const PaneLoading: Story = {
  name: 'Pane · loading',
  render: () => <Pane><IntegrityPane flag="suspect_transcode" data={undefined} loading /></Pane>,
};

export const Advisor: Story = {
  name: 'Duplicate advisor',
  render: () => <Pane width={720}><DuplicateAdvisor copies={[A, B]} recommendation={recommendCopy(A, B)} moreCopies={1} /></Pane>,
};

export const AdvisorTie: Story = {
  name: 'Duplicate advisor · too close to call',
  render: () => <Pane width={720}><DuplicateAdvisor copies={[B, { ...B, letter: 'B', albumId: 'b2', folder: 'Burial/Untrue (copy)' }]} recommendation={{ keep: null, other: null, reasons: [] }} /></Pane>,
};

export const AdvisorUnmeasured: Story = {
  name: 'Duplicate advisor · not measured enough',
  render: () => {
    // copy A was only partly measured: no keeper is named from that
    const partial = { ...A, spectralChecked: 4, losslessVerdicts: 2, decodeOk: 0 };
    return <Pane width={720}><DuplicateAdvisor copies={[partial, B]} recommendation={recommendCopy(partial, B)} /></Pane>;
  },
};

export const Badges: Story = {
  name: 'Quiet marks',
  render: () => (
    <Pane width={420}>
      <div style={{ display: 'grid', gap: 12 }}>
        <IntegrityBadges drScore={14} accurateRipStatus="verified" accurateRipConfidence={24} />
        <IntegrityBadges drScore={6} suspectTracks={2} />
        <IntegrityBadges drScore={11} accurateRipStatus="mismatch" corruptTracks={1} />
      </div>
    </Pane>
  ),
};

export const PhoneSpectrogram: Story = {
  name: 'Phone · spectrogram',
  tags: ['phone'],
  globals: { viewport: { value: 'phone' } },
  render: () => (
    <div style={{ padding: 16, background: 'var(--surface)', minHeight: '100dvh', boxSizing: 'border-box' }}>
      <SpectrogramPreview src={SPECTROGRAM_SUSPECT_SRC} sampleRate={44_100} cutoffHz={16_100} confidence={0.92} trackLabel="02 · Archangel" />
    </div>
  ),
};

export const PhoneAdvisor: Story = {
  name: 'Phone · duplicate advisor',
  tags: ['phone'],
  globals: { viewport: { value: 'phone' } },
  render: () => (
    <div style={{ padding: 16, background: 'var(--surface)', minHeight: '100dvh', boxSizing: 'border-box' }}>
      <DuplicateAdvisor copies={[A, B]} recommendation={recommendCopy(A, B)} />
    </div>
  ),
};
