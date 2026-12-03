/**
 * PDF Booklet Viewer & Sleeve Scan Gallery stories (Living Liner §3.5):
 * - DesktopReady: full-height PDF modal with slim header and sandboxed iframe preview
 * - DesktopStaging: graceful 202 Accepted staging state while worker-files reads NAS
 * - DesktopOffline: graceful 503 offline music folder state with retry action
 * - PhoneSheet: lightweight bottom sheet with Open PDF + Download (zero mobile iframe)
 * - SleeveGalleryDesktop & SleeveGalleryPhone: keyboard/touch lightbox with thumbnail strip
 */
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import type { SidecarBooklet } from '@tagave/shared';
import type { SleeveSlide } from '../features/albums/detail/AlbumLinerNotes';
import { BookletViewerModal, type BookletLoadStatus } from '../features/albums/detail/BookletViewerModal';
import { SleeveGallery } from '../features/albums/detail/SleeveGallery';
import { COVERS } from './adaptiveCovers';

const noop = () => undefined;

const MOCK_PDF_PREVIEW_URI = `data:text/html;charset=utf-8,${encodeURIComponent(
  '<!doctype html><html><body style="margin:0;padding:40px;font-family:system-ui,sans-serif;background:#f6f8fa;color:#16202a;"><div style="max-width:680px;margin:0 auto;padding:40px;background:#fff;border:1px solid #dce2e8;border-radius:8px;"><p style="font-size:11px;letter-spacing:0.14em;text-transform:uppercase;color:#5e6975;margin:0 0 12px;">Talk Talk · Verve 847 717-2 · Page 1 of 16</p><h1 style="font-weight:300;font-size:28px;margin:0 0 16px;">Laughing Stock</h1><p style="line-height:1.65;color:#46525e;">Recorded at Wessex Sound Studios, London, September 1990 to April 1991. Produced by Tim Friese-Greene. Engineered by Phill Brown.</p></div></body></html>',
)}`;

const BOOKLET: SidecarBooklet = {
  id: 'bk-1',
  filename: 'Laughing Stock (16p Booklet).pdf',
  sizeBytes: 4_404_019,
  ready: true,
  contentUrl: MOCK_PDF_PREVIEW_URI,
};

const SLIDES: SleeveSlide[] = [
  { id: 'front', label: 'Front', src: COVERS.pastel.src },
  { id: 'back', label: 'Back', src: COVERS.moody.src },
  { id: 'inlay', label: 'Inlay', src: COVERS.mono.src },
  { id: 'disc', label: 'Disc', src: COVERS.bright.src },
];

interface BookletStoryArgs {
  mode: 'booklet' | 'gallery';
  status?: BookletLoadStatus;
  mobile?: boolean;
}

function BookletAndGalleryStory({ mode, status = 'ready', mobile = false }: BookletStoryArgs) {
  const [index, setIndex] = useState(1);
  if (mode === 'gallery') {
    return (
      <div style={{ minHeight: '100dvh' }}>
        <SleeveGallery
          slides={SLIDES}
          index={index}
          albumTitle="Laughing Stock"
          onIndexChange={setIndex}
          onClose={noop}
        />
      </div>
    );
  }
  return (
    <div style={{ minHeight: '100dvh' }}>
      <BookletViewerModal
        booklet={BOOKLET}
        onClose={noop}
        mobileOverride={mobile}
        initialStatus={status}
      />
    </div>
  );
}

const meta = {
  title: 'Pages/Album › Booklet & Sleeve',
  component: BookletAndGalleryStory,
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component: 'PDF booklet viewer modal on desktop (handling ready, 202 staging, and 503 offline states), crisp native-open bottom sheet on mobile, and keyboard-navigable sleeve scan lightbox gallery.',
      },
    },
  },
  args: { mode: 'booklet', status: 'ready', mobile: false },
} satisfies Meta<typeof BookletAndGalleryStory>;

export default meta;
type Story = StoryObj<typeof meta>;

export const DesktopReady: Story = {
  name: 'Booklet · Desktop Ready',
  tags: ['viewport-1280'],
  args: { mode: 'booklet', status: 'ready', mobile: false },
};

export const DesktopStaging: Story = {
  name: 'Booklet · Desktop Staging (202)',
  tags: ['viewport-1280'],
  args: { mode: 'booklet', status: 'staging', mobile: false },
};

export const DesktopOffline: Story = {
  name: 'Booklet · Desktop Offline (503)',
  tags: ['viewport-1280'],
  args: { mode: 'booklet', status: 'offline', mobile: false },
};

export const PhoneSheet: Story = {
  name: 'Booklet · Phone Sheet (390)',
  tags: ['phone'],
  globals: { viewport: { value: 'phone' } },
  args: { mode: 'booklet', status: 'ready', mobile: true },
};

export const SleeveGalleryDesktop: Story = {
  name: 'Sleeve Gallery · Desktop',
  tags: ['viewport-1280'],
  args: { mode: 'gallery' },
};

export const SleeveGalleryPhone: Story = {
  name: 'Sleeve Gallery · Phone (390)',
  tags: ['phone'],
  globals: { viewport: { value: 'phone' } },
  args: { mode: 'gallery' },
};
