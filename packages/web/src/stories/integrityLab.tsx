/**
 * Integrity Lab story frames (Track 4 §4.1, PR 3B): Resolve gaps with the
 * lab's bodies and action bars, fed from integrityFixtures. Pure views.
 */
import { useState } from 'react';
import { AttentionView, type AttentionGapItem } from '../features/care/AttentionPage';
import { DuplicateAdvisor } from '../features/care/integrity/DuplicateAdvisor';
import { CorruptGapActions, DuplicateGapActions, TranscodeGapActions } from '../features/care/integrity/GapLabActions';
import { IntegrityPane } from '../features/care/integrity/IntegrityPane';
import { advisorCopy, recommendCopy } from '../features/care/integrity/integrityModel';
import { COVER_SRC } from './fixtures';
import { CORRUPT_ALBUM, DUPLICATE_A, DUPLICATE_B, SUSPECT_ALBUM } from './integrityFixtures';
import { SPECTROGRAM_SUSPECT_SRC } from './spectrogramFixture';

const noop = () => undefined;

const LAB_GAPS: AttentionGapItem[] = [
  {
    id: 'lab-transcode', kind: 'quality', flag: 'suspect_transcode', subjectType: 'local_album', subjectId: SUSPECT_ALBUM.albumId,
    subjectTitle: 'Untrue', subjectArtist: 'Burial', folder: 'Burial/2007 - Untrue',
    details: { flags: { suspect_transcode: 3 } }, firstSeenAt: '2026-12-01T10:00:00Z', coverUrl: COVER_SRC,
  },
  {
    id: 'lab-duplicate', kind: 'duplicate', subjectType: 'release_group', subjectId: '00000000-0000-4000-8000-000000000009',
    subjectTitle: 'Untrue', subjectArtist: 'Burial', folder: null,
    details: { count: 2, albumIds: [DUPLICATE_A.albumId, DUPLICATE_B.albumId] }, firstSeenAt: '2026-12-01T09:00:00Z', coverUrl: COVER_SRC,
  },
  {
    id: 'lab-corrupt', kind: 'quality', flag: 'corrupt_audio', subjectType: 'local_album', subjectId: CORRUPT_ALBUM.albumId,
    subjectTitle: 'Wolves', subjectArtist: 'Sorrow', folder: 'Sorrow/2015 - Wolves',
    details: { flags: { corrupt_audio: 2 } }, firstSeenAt: '2026-11-30T08:00:00Z', coverUrl: COVER_SRC,
  },
];

const LAB_COUNTS = { quality: 2, duplicate: 1, incomplete_album: 4, one_file_album: 1 };

const spectrogramSrc = () => SPECTROGRAM_SUSPECT_SRC;

/** AttentionView with the lab wired to fixtures; `selected` picks the gap shown on the right. */
export function LabWorkbench({ selected = 'lab-transcode', initialMobileDetail = false }: { selected?: string; initialMobileDetail?: boolean }) {
  const [kind, setKind] = useState('all');
  const [selectedId, setSelectedId] = useState<string | null>(selected);
  const items = kind === 'all' ? LAB_GAPS : LAB_GAPS.filter((g) => g.kind === kind);
  const decide = { deciding: null, onDecide: noop };
  return (
    <AttentionView
      items={items}
      counts={LAB_COUNTS}
      kind={kind}
      onKind={(k) => { setKind(k); setSelectedId(null); }}
      selectedId={selectedId}
      onSelect={setSelectedId}
      onDecide={noop}
      keyboard={false}
      initialMobileDetail={initialMobileDetail}
      renderLab={(g, frame) => {
        if (g.flag === 'suspect_transcode') {
          return frame(
            <IntegrityPane flag="suspect_transcode" data={SUSPECT_ALBUM} spectrogramSrc={spectrogramSrc} />,
            <TranscodeGapActions {...decide} />,
          );
        }
        if (g.flag === 'corrupt_audio') {
          return frame(<IntegrityPane flag="corrupt_audio" data={CORRUPT_ALBUM} />, <CorruptGapActions {...decide} onRecheck={noop} />);
        }
        if (g.kind === 'duplicate') {
          const a = advisorCopy('A', DUPLICATE_A);
          const b = advisorCopy('B', DUPLICATE_B);
          const rec = recommendCopy(a, b);
          return frame(
            <DuplicateAdvisor copies={[a, b]} recommendation={rec} />,
            <DuplicateGapActions
              {...decide}
              choices={rec.keep && rec.other ? [{ keep: rec.keep.letter, other: rec.other.letter, onKeep: noop }] : [{ keep: 'A', other: 'B', onKeep: noop }, { keep: 'B', other: 'A', onKeep: noop }]}
              recommended={!!rec.keep}
              trashLabel="Trash"
              onKeepBoth={noop}
            />,
          );
        }
        return null;
      }}
    />
  );
}
