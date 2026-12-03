import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import type { BarcodeLookupView } from '@tagave/shared';
import { EMPTY_DRAFT, PhysicalCopySheet, draftOf, type PhysicalCopyFormProps } from '../features/collection/PhysicalCopyDrawer';

const noop = () => undefined;

const LOOKUP: BarcodeLookupView = {
  code: '5012394144777',
  physical: [{ itemId: 'c1', title: 'Yellow & Green', artist: 'Baroness', format: 'Vinyl', shelfLocation: 'B3' }],
  digital: [{ albumId: 'a1', title: 'Yellow & Green', artist: 'Baroness', quality: 'FLAC 24/96' }],
  candidates: [
    {
      source: 'musicbrainz', releaseMbid: 'b1a1-0001', releaseGroupMbid: 'g1', discogsReleaseId: null, title: 'Yellow & Green', artist: 'Baroness',
      year: 2012, country: 'US', format: '2×Vinyl', label: 'Relapse Records', catalogNumber: 'RR 7155', ownedDigital: true, ownedPhysical: true, inWantlist: false,
    },
    {
      source: 'musicbrainz', releaseMbid: 'b1a1-0002', releaseGroupMbid: 'g1', discogsReleaseId: null, title: 'Yellow & Green', artist: 'Baroness',
      year: 2012, country: 'XE', format: '2×CD', label: 'Relapse Records', catalogNumber: 'RR 7155-2', ownedDigital: true, ownedPhysical: false, inWantlist: false,
    },
    {
      source: 'discogs', releaseMbid: null, releaseGroupMbid: null, discogsReleaseId: 3717454, title: 'Yellow & Green', artist: 'Baroness',
      year: 2019, country: 'Europe', format: 'Vinyl', label: 'Abraxan Hymns', catalogNumber: 'AH 019', ownedDigital: false, ownedPhysical: false, inWantlist: true,
    },
  ],
  remote: { musicbrainz: 'ok', discogs: 'ok' },
};

const NOT_OWNED: BarcodeLookupView = {
  code: '0724384960650', physical: [], digital: [],
  candidates: [{
    source: 'musicbrainz', releaseMbid: 'c2', releaseGroupMbid: 'g2', discogsReleaseId: null, title: 'Kid A', artist: 'Radiohead',
    year: 2000, country: 'GB', format: 'CD', label: 'Parlophone', catalogNumber: '7243 5 27753 2 3', ownedDigital: false, ownedPhysical: false, inWantlist: false,
  }],
  remote: { musicbrainz: 'ok', discogs: 'skipped' },
};

const ADD: PhysicalCopyFormProps = {
  mode: 'add', identityEditable: true, initial: { ...EMPTY_DRAFT, barcode: LOOKUP.code },
  lookup: { pending: false, view: LOOKUP, error: null }, onLookup: noop, onSubmit: noop, onCancel: noop, saving: false, error: null,
};

const DISCOGS_COPY: PhysicalCopyFormProps = {
  mode: 'edit', identityEditable: false, discogsCopy: true, formatLabel: '2×Vinyl',
  initial: draftOf({
    id: 'c3', format: '2×Vinyl', basicInfo: { title: 'Purple', artists: ['Baroness'], year: 2015 },
    mediaCondition: 'Near Mint (NM or M-)', sleeveCondition: 'Very Good Plus (VG+)', notes: 'Signed by the band at the Paradiso show.',
    shelfLocation: 'A2', purchaseDate: '2024-06-14', purchasePriceCents: 3400, purchaseCurrency: 'EUR', purchaseShop: 'Concerto, Amsterdam',
    matrixRunout: 'RR 7155-1A  /  RR 7155-1B', barcode: '781676715513',
  }),
  onSubmit: noop, onCancel: noop, saving: false, error: null,
};

const TAGAVE_COPY: PhysicalCopyFormProps = {
  mode: 'edit', identityEditable: true,
  initial: draftOf({
    id: 'c4', format: 'Cassette', basicInfo: { title: 'Field Tape No. 3', artists: ['Robin'], year: 1997 },
    shelfLocation: 'Crate 7', purchasePriceCents: 400, purchaseCurrency: 'EUR', purchaseShop: 'Flea market, Utrecht', source: { label: 'tagave', relayed: false, local: true },
  }),
  onSubmit: noop, onCancel: noop, saving: false, error: null,
};

/** The sheet, open, as the Physical collection page shows it. */
function Drawer({ form, side }: { form: PhysicalCopyFormProps; side: 'bottom' | 'right' }) {
  const [open, setOpen] = useState(true);
  return <PhysicalCopySheet open={open} onOpenChange={setOpen} side={side} form={form} />;
}

const meta = {
  title: 'Pages/Collection › Record details',
  component: Drawer,
  args: { form: ADD, side: 'right' },
  parameters: {
    docs: {
      description: {
        component: 'Record Store Mode: add a record kept in tagave alone (no Discogs needed), or change a copy’s shelf, purchase, matrix / runout and barcode. Adding starts with the barcode: Look up answers from the library first, then lists the pressings MusicBrainz and Discogs know. A sheet from the bottom on a phone, from the right on a desktop. A Discogs copy’s title and format come from Discogs; its notes and grades go back there, its collector fields never do.',
      },
    },
  },
} satisfies Meta<typeof Drawer>;
export default meta;
type Story = StoryObj<typeof meta>;

export const AddDesktop: Story = { name: 'Add · Desktop, already owned', tags: ['shot-viewport', 'viewport-1280'] };
export const AddPhone: Story = { name: 'Add · Phone, already owned', tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: { side: 'bottom' } };
export const AddNotOwnedPhone: Story = {
  name: 'Add · Phone, not in the library',
  tags: ['phone'],
  globals: { viewport: { value: 'phone' } },
  args: { side: 'bottom', form: { ...ADD, initial: { ...EMPTY_DRAFT, barcode: NOT_OWNED.code }, lookup: { pending: false, view: NOT_OWNED, error: null } } },
};
export const AddEmptyPhone: Story = {
  name: 'Add · Phone, before a lookup',
  tags: ['phone'],
  globals: { viewport: { value: 'phone' } },
  args: { side: 'bottom', form: { ...ADD, initial: EMPTY_DRAFT, lookup: { pending: false, view: null, error: null } } },
};
export const EditDiscogsDesktop: Story = { name: 'Edit · Desktop, a Discogs copy', tags: ['shot-viewport', 'viewport-1280'], args: { form: DISCOGS_COPY } };
export const EditDiscogsPhone: Story = { name: 'Edit · Phone, a Discogs copy', tags: ['phone'], globals: { viewport: { value: 'phone' } }, args: { side: 'bottom', form: DISCOGS_COPY } };
export const EditTagaveDesktop: Story = { name: 'Edit · Desktop, kept in tagave', tags: ['shot-viewport', 'viewport-1280'], args: { form: TAGAVE_COPY } };
export const EditTagavePhone: Story = {
  name: 'Edit · Phone, kept in tagave, not saved',
  tags: ['phone'],
  globals: { viewport: { value: 'phone' } },
  args: { side: 'bottom', form: { ...TAGAVE_COPY, error: 'Not saved. Try again.' } },
};
