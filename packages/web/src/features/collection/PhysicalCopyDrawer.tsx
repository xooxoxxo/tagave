/**
 * A physical copy's details (Record Store Mode, Track 4 Bet #4): add a record
 * tagave keeps on its own, no Discogs needed, or change a copy's shelf,
 * purchase, matrix / runout and barcode. A sheet from the bottom on a phone
 * (the shop counter is the main place this opens), from the right on a desktop.
 *
 * Adding starts with the barcode: Look up answers from the library first
 * ("Already owned on Vinyl (Shelf B3) · FLAC 24/96"), then lists the
 * pressings MusicBrainz and Discogs know; Use fills the record in from one.
 * A Discogs copy's title and format come from Discogs and are not edited
 * here; its notes and grades go back to Discogs, its collector fields never do.
 */
import { useEffect, useId, useState, type FormEvent, type RefObject } from 'react';
import {
  CONDITION_GRADES, PHYSICAL_FORMATS, barcodeOwnedLine, normalizeBarcode,
  type BarcodeCandidate, type BarcodeLookupView, type PhysicalAddRequest, type PhysicalFormat, type PhysicalPatchRequest,
} from '@tagave/shared';
import { Badge, Button, SegmentedControl, Select, TextField, Textarea, showToast } from '../../ui/primitives';
import { Sheet } from '../../ui/primitives/Sheet';
import { useAddPhysicalCopy, useBarcodeLookup, useUpdatePhysicalCopy } from './usePhysicalCopies';
import styles from './PhysicalCopyDrawer.module.css';

/** Every field as the form holds it: text, so an empty field is ''. */
export interface PhysicalCopyDraft {
  barcode: string;
  title: string;
  artist: string;
  year: string;
  format: PhysicalFormat;
  shelfLocation: string;
  mediaCondition: string;
  sleeveCondition: string;
  purchaseDate: string;
  purchasePrice: string;
  purchaseCurrency: string;
  purchaseShop: string;
  matrixRunout: string;
  notes: string;
}

export const EMPTY_DRAFT: PhysicalCopyDraft = {
  barcode: '', title: '', artist: '', year: '', format: 'Vinyl', shelfLocation: '', mediaCondition: '', sleeveCondition: '',
  purchaseDate: '', purchasePrice: '', purchaseCurrency: '', purchaseShop: '', matrixRunout: '', notes: '',
};

/** The copy as the collection list answers it (the fields the drawer edits). */
export interface PhysicalCopyItem {
  id: string;
  format: string | null;
  basicInfo: { title?: string; artists?: string[]; year?: number } | null;
  mediaCondition?: string | null;
  sleeveCondition?: string | null;
  notes?: string | null;
  shelfLocation?: string | null;
  purchaseDate?: string | null;
  purchasePriceCents?: number | null;
  purchaseCurrency?: string | null;
  purchaseShop?: string | null;
  matrixRunout?: string | null;
  barcode?: string | null;
  source?: { label: string; relayed: boolean; local?: boolean };
}

/** A provider's medium name ("12\" Vinyl", "2×CD", "Enhanced CD", "Cassette") as one of the form's formats. */
export const formatOf = (format: string | null): PhysicalFormat => {
  const first = (format ?? '').replace(/^\d+×/, '').split(',')[0]!.trim();
  if (!first) return 'Vinyl';
  if ((PHYSICAL_FORMATS as readonly string[]).includes(first)) return first as PhysicalFormat;
  if (/vinyl|\bLP\b|\d+"/i.test(first)) return 'Vinyl';
  if (/\bCD\b|compact disc|SACD/i.test(first)) return 'CD';
  if (/cassette/i.test(first)) return 'Cassette';
  return 'Other';
};

/** "12.50" from 1250 cents; '' for none. */
const priceText = (cents: number | null | undefined) => (cents == null ? '' : (cents / 100).toFixed(2));

/** 1250 from "12.50" or "12,5"; null for an empty field; NaN for what is not a price. */
export function centsOf(text: string): number | null {
  const t = text.trim().replace(',', '.');
  if (!t) return null;
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(t)) return Number.NaN;
  return Math.round(parseFloat(t) * 100);
}

export function draftOf(item: PhysicalCopyItem): PhysicalCopyDraft {
  return {
    barcode: item.barcode ?? '',
    title: item.basicInfo?.title ?? '',
    artist: (item.basicInfo?.artists ?? []).join(', '),
    year: item.basicInfo?.year ? String(item.basicInfo.year) : '',
    format: formatOf(item.format),
    shelfLocation: item.shelfLocation ?? '',
    mediaCondition: item.mediaCondition ?? '',
    sleeveCondition: item.sleeveCondition ?? '',
    purchaseDate: item.purchaseDate ?? '',
    purchasePrice: priceText(item.purchasePriceCents),
    purchaseCurrency: item.purchaseCurrency ?? '',
    purchaseShop: item.purchaseShop ?? '',
    matrixRunout: item.matrixRunout ?? '',
    notes: item.notes ?? '',
  };
}

/** The form's first values: the copy's, or an empty add (with the scanner's barcode when it opened this). */
export function initialDraft(item: PhysicalCopyItem | null | undefined, initialBarcode?: string): PhysicalCopyDraft {
  if (item) return draftOf(item);
  return initialBarcode ? { ...EMPTY_DRAFT, barcode: initialBarcode } : EMPTY_DRAFT;
}

/** The lookup the add form shows: the drawer's own (the full one first), else the scanner's. */
export function addLookupView(full: BarcodeLookupView | null | undefined, local: BarcodeLookupView | null | undefined, scanned: BarcodeLookupView | null | undefined): BarcodeLookupView | null {
  return full ?? local ?? scanned ?? null;
}

/** What a picked pressing tells the add: the release tagave places the copy by. */
type PressingPick = Pick<BarcodeCandidate, 'releaseMbid' | 'releaseGroupMbid' | 'discogsReleaseId'>;

/** A field's problem, before anything is sent; null when the draft can be saved. */
export function draftProblem(d: PhysicalCopyDraft, needsTitle: boolean): { field: keyof PhysicalCopyDraft; message: string } | null {
  if (needsTitle && !d.title.trim()) return { field: 'title', message: 'Give the record a title' };
  if (d.barcode.trim() && !normalizeBarcode(d.barcode)) return { field: 'barcode', message: 'Not a barcode' };
  if (d.year.trim() && !/^\d{4}$/.test(d.year.trim())) return { field: 'year', message: 'Use a year like 1997' };
  if (Number.isNaN(centsOf(d.purchasePrice))) return { field: 'purchasePrice', message: 'Use a price like 12.50' };
  if (d.purchaseCurrency.trim() && !/^[A-Za-z]{3}$/.test(d.purchaseCurrency.trim())) return { field: 'purchaseCurrency', message: 'Three letters, like EUR' };
  return null;
}

/** The fields every copy takes, as the API reads them ('' clears). A linked app's copy keeps its notes and grades there. */
function collectorBody(d: PhysicalCopyDraft, synced = true) {
  return {
    barcode: d.barcode.trim(),
    shelfLocation: d.shelfLocation.trim(),
    purchaseDate: d.purchaseDate,
    purchasePriceCents: centsOf(d.purchasePrice),
    purchaseCurrency: d.purchaseCurrency.trim(),
    purchaseShop: d.purchaseShop.trim(),
    matrixRunout: d.matrixRunout.trim(),
    ...(synced ? { mediaCondition: d.mediaCondition, sleeveCondition: d.sleeveCondition, notes: d.notes.trim() } : {}),
  };
}

export function addBody(d: PhysicalCopyDraft, pick: PressingPick | null): PhysicalAddRequest {
  const year = d.year.trim() ? parseInt(d.year, 10) : null;
  return {
    source: 'tagave',
    ...collectorBody(d),
    ...(d.title.trim() ? { title: d.title.trim() } : {}),
    ...(d.artist.trim() ? { artist: d.artist.trim() } : {}),
    ...(year ? { year } : {}),
    format: d.format,
    ...(pick?.releaseMbid ? { releaseMbid: pick.releaseMbid } : {}),
    ...(pick?.releaseGroupMbid ? { releaseGroupMbid: pick.releaseGroupMbid } : {}),
    ...(pick?.discogsReleaseId ? { discogsReleaseId: pick.discogsReleaseId } : {}),
  };
}

function fullPatch(d: PhysicalCopyDraft, identityEditable: boolean, linkedApp: boolean): Record<string, unknown> {
  const year = d.year.trim() ? parseInt(d.year, 10) : null;
  return {
    ...collectorBody(d, !linkedApp),
    ...(identityEditable ? { title: d.title.trim(), artist: d.artist.trim(), year, format: d.format } : {}),
  };
}

/**
 * Only what the owner changed since the drawer opened: a field someone else
 * (or a Discogs sync) changed meanwhile is not written back with its old value.
 */
export function patchBody(d: PhysicalCopyDraft, initial: PhysicalCopyDraft, identityEditable: boolean, linkedApp = false): PhysicalPatchRequest {
  const now = fullPatch(d, identityEditable, linkedApp);
  const before = fullPatch(initial, identityEditable, linkedApp);
  return Object.fromEntries(Object.entries(now).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(before[k]))) as PhysicalPatchRequest;
}

const FORMAT_OPTIONS = PHYSICAL_FORMATS.map((f) => ({ value: f, label: f }));

export interface PhysicalCopyFormProps {
  mode: 'add' | 'edit';
  /** a copy kept in tagave alone: its title, artist, year and format are its own to change */
  identityEditable: boolean;
  /** a Discogs copy: notes and grades go back to Discogs */
  discogsCopy?: boolean;
  /** a linked app's copy: only the fields tagave keeps (its notes and grades are changed in that app) */
  linkedApp?: boolean;
  /** a Discogs or linked app's copy: its format as the list shows it ("2×Vinyl") */
  formatLabel?: string | null | undefined;
  initial: PhysicalCopyDraft;
  /** the barcode lookup, when adding */
  lookup?: {
    pending: boolean;
    view: BarcodeLookupView | null;
    error: string | null;
    /** the library answered; MusicBrainz and Discogs are still being asked */
    remotePending?: boolean;
  };
  onLookup?: ((code: string) => void) | undefined;
  onSubmit: (draft: PhysicalCopyDraft, pick: PressingPick | null) => void;
  onCancel: () => void;
  saving: boolean;
  error: string | null;
}

/** The form alone, driven by props (stories, tests). */
export function PhysicalCopyForm({ mode, identityEditable, discogsCopy = false, linkedApp = false, formatLabel, initial, lookup, onLookup, onSubmit, onCancel, saving, error }: PhysicalCopyFormProps) {
  const [draft, setDraft] = useState(initial);
  const [pick, setPick] = useState<(PressingPick & { label: string }) | null>(null);
  const [problem, setProblem] = useState<ReturnType<typeof draftProblem>>(null);
  const headingId = useId();
  const set = <K extends keyof PhysicalCopyDraft>(key: K, value: PhysicalCopyDraft[K]) => {
    setDraft((d) => ({ ...d, [key]: value }));
    if (problem?.field === key) setProblem(null);
  };
  const fieldError = (key: keyof PhysicalCopyDraft) => (problem?.field === key ? problem.message : undefined);

  const use = (c: BarcodeCandidate) => {
    setDraft((d) => ({
      ...d,
      title: c.title,
      artist: c.artist,
      year: c.year ? String(c.year) : d.year,
      format: c.format ? formatOf(c.format) : d.format,
    }));
    setPick({ releaseMbid: c.releaseMbid, releaseGroupMbid: c.releaseGroupMbid, discogsReleaseId: c.discogsReleaseId, label: c.title });
    setProblem(null);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const found = draftProblem(draft, identityEditable && !pick);
    setProblem(found);
    if (!found) onSubmit(draft, pick);
  };

  // a lookup speaks for the barcode it was made for: typing another one hides it
  const view = lookup?.view && lookup.view.code === normalizeBarcode(draft.barcode) ? lookup.view : null;
  const owned = view ? barcodeOwnedLine(view) : null;
  const canLookUp = !!onLookup && !!normalizeBarcode(draft.barcode);

  return (
    <form className={styles.form} onSubmit={submit} aria-labelledby={headingId} noValidate>
      <header className={styles.head}>
        <span id={headingId} className={styles.title}>{mode === 'add' ? 'Add a record' : 'Record details'}</span>
        {mode === 'add' && <span className={styles.subtitle}>Kept in tagave, no Discogs needed</span>}
      </header>

      <div className={styles.body}>
        <section className={styles.group} aria-label="Barcode">
          <div className={styles.lookupRow}>
            <TextField
              label="Barcode" inputMode="numeric" autoComplete="off" placeholder="EAN or UPC"
              value={draft.barcode} onChange={(e) => { set('barcode', e.target.value); setPick(null); }} error={fieldError('barcode')}
              onKeyDown={(e) => { if (e.key === 'Enter' && onLookup && canLookUp) { e.preventDefault(); onLookup(normalizeBarcode(draft.barcode)!); } }}
            />
            {onLookup && (
              <Button variant="secondary" className={styles.lookupButton} loading={!!lookup?.pending} disabled={!canLookUp}
                onClick={() => onLookup(normalizeBarcode(draft.barcode)!)}>Look up</Button>
            )}
          </div>
          {lookup?.error && <p className={styles.note} role="alert">{lookup.error}</p>}
          {view && (
            <div className={styles.lookup} aria-live="polite">
              <p className={styles.status}>
                <span className={owned ? `${styles.dot} ${styles.dotOk}` : styles.dot} aria-hidden="true" />
                {owned ?? 'Not in your library yet'}
              </p>
              {lookup?.remotePending && <p className={styles.note} role="status">Asking MusicBrainz and Discogs…</p>}
              {view.candidates.length > 0 && (
                <ul className={styles.candidates} aria-label="Pressings with this barcode">
                  {view.candidates.map((c) => {
                    const facts = [c.year, c.country, c.format, [c.label, c.catalogNumber].filter(Boolean).join(' ')].filter(Boolean);
                    const picked = !!pick && pick.releaseMbid === c.releaseMbid && pick.discogsReleaseId === c.discogsReleaseId;
                    return (
                      <li key={`${c.source}:${c.releaseMbid ?? c.discogsReleaseId}`} className={styles.candidate}>
                        <span className={styles.candidateText}>
                          <span className={styles.candidateTitle} dir="auto">{c.title}</span>
                          <span className={styles.candidateMeta} dir="auto">{[c.artist, ...facts].join(' · ')}</span>
                          {(c.ownedDigital || c.ownedPhysical || c.inWantlist) && (
                            <span className={styles.candidateMarks}>
                              {c.ownedPhysical && <Badge size="sm" tone="success">On the shelf</Badge>}
                              {c.ownedDigital && <Badge size="sm" tone="success">On disk</Badge>}
                              {c.inWantlist && <Badge size="sm" tone="accent">Wanted</Badge>}
                            </span>
                          )}
                        </span>
                        <Button size="sm" variant="secondary" aria-pressed={picked} onClick={() => use(c)}
                          aria-label={`Use ${c.title}${facts.length ? `, ${facts.join(', ')}` : ''}`}>{picked ? 'Using' : 'Use'}</Button>
                      </li>
                    );
                  })}
                </ul>
              )}
              {!lookup?.remotePending && view.candidates.length === 0 && view.remote.musicbrainz !== 'ok' && view.remote.discogs !== 'ok' && (
                <p className={styles.note}>MusicBrainz and Discogs did not answer. Fill the record in by hand.</p>
              )}
            </div>
          )}
        </section>

        <section className={styles.group} aria-label="Record">
          <h3 className={styles.groupHead}>Record</h3>
          {identityEditable ? (
            <>
              <TextField label="Title" required={!pick} value={draft.title} onChange={(e) => set('title', e.target.value)} error={fieldError('title')} dir="auto" />
              <TextField label="Artist" value={draft.artist} onChange={(e) => set('artist', e.target.value)} dir="auto" />
              <div className={styles.pair}>
                <TextField label="Year" inputMode="numeric" maxLength={4} value={draft.year} onChange={(e) => set('year', e.target.value)} error={fieldError('year')} className={styles.short} />
                <div className={styles.formatField}>
                  <span className={styles.label} aria-hidden="true">Format</span>
                  <SegmentedControl size="sm" label="Format" options={FORMAT_OPTIONS} value={draft.format} onChange={(v) => set('format', v)} />
                </div>
              </div>
            </>
          ) : (
            <p className={styles.fixed}>
              <span className={styles.candidateTitle} dir="auto">{draft.title || 'Untitled record'}</span>
              <span className={styles.candidateMeta} dir="auto">{[draft.artist, draft.year, formatLabel ?? draft.format].filter(Boolean).join(' · ')}</span>
            </p>
          )}
        </section>

        <section className={styles.group} aria-label="Shelf and condition">
          <h3 className={styles.groupHead}>Shelf and condition</h3>
          <TextField label="Shelf" placeholder="B3, Crate 7" maxLength={120} value={draft.shelfLocation} onChange={(e) => set('shelfLocation', e.target.value)} />
          {!linkedApp && (
            <div className={styles.pair}>
              <GradeSelect label="Media" value={draft.mediaCondition} onChange={(v) => set('mediaCondition', v)} />
              <GradeSelect label="Sleeve" value={draft.sleeveCondition} onChange={(v) => set('sleeveCondition', v)} />
            </div>
          )}
        </section>

        <section className={styles.group} aria-label="Purchase">
          <h3 className={styles.groupHead}>Purchase</h3>
          <div className={styles.pair}>
            <TextField label="Date" type="date" value={draft.purchaseDate} onChange={(e) => set('purchaseDate', e.target.value)} />
            <div className={styles.price}>
              <TextField label="Price" inputMode="decimal" placeholder="12.50" value={draft.purchasePrice} onChange={(e) => set('purchasePrice', e.target.value)} error={fieldError('purchasePrice')} />
              <TextField label="Currency" placeholder="EUR" maxLength={3} autoCapitalize="characters" value={draft.purchaseCurrency}
                onChange={(e) => set('purchaseCurrency', e.target.value.toUpperCase())} error={fieldError('purchaseCurrency')} className={styles.currency} />
            </div>
          </div>
          <TextField label="Shop" maxLength={160} value={draft.purchaseShop} onChange={(e) => set('purchaseShop', e.target.value)} dir="auto" />
        </section>

        <section className={styles.group} aria-label="Pressing">
          <h3 className={styles.groupHead}>Pressing</h3>
          <TextAreaField label="Matrix / runout" value={draft.matrixRunout} onChange={(v) => set('matrixRunout', v)} mono />
          {linkedApp ? (
            <p className={styles.hint}>Notes and grades come from the linked app. Change them there.</p>
          ) : (
            <TextAreaField label="Notes" value={draft.notes} onChange={(v) => set('notes', v)}
              hint={discogsCopy ? 'Notes and grades also change on Discogs. Shelf, purchase and matrix stay in tagave.' : undefined} />
          )}
        </section>
      </div>

      <footer className={styles.foot}>
        {error && <p className={styles.error} role="alert">{error}</p>}
        <div className={styles.actions}>
          <Button type="submit" loading={saving}>{mode === 'add' ? 'Add record' : 'Save'}</Button>
          <Button variant="quiet" onClick={onCancel}>Cancel</Button>
        </div>
      </footer>
    </form>
  );
}

function GradeSelect({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  const id = useId();
  return (
    <div className={styles.field}>
      <label className={styles.label} htmlFor={id}>{label}</label>
      <Select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Not set</option>
        {CONDITION_GRADES.map((g) => <option key={g} value={g}>{g}</option>)}
        {value && !(CONDITION_GRADES as readonly string[]).includes(value) && <option value={value}>{value}</option>}
      </Select>
    </div>
  );
}

function TextAreaField({ label, value, onChange, hint, mono = false }: { label: string; value: string; onChange: (v: string) => void; hint?: string | undefined; mono?: boolean }) {
  const id = useId();
  return (
    <div className={styles.field}>
      <label className={styles.label} htmlFor={id}>{label}</label>
      <Textarea id={id} rows={2} value={value} onChange={(e) => onChange(e.target.value)} className={mono ? styles.mono : undefined}
        {...(hint ? { 'aria-describedby': `${id}-hint` } : {})} />
      {hint && <p id={`${id}-hint`} className={styles.hint}>{hint}</p>}
    </div>
  );
}

/** The sheet with the form in it, driven by props (the drawer, stories). */
export function PhysicalCopySheet({ open, onOpenChange, side, returnFocus, form }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side: 'bottom' | 'right';
  returnFocus?: RefObject<HTMLElement | null> | undefined;
  form: PhysicalCopyFormProps;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange} title={form.mode === 'edit' ? 'Record details' : 'Add a record'} side={side} returnFocus={returnFocus} className={styles.sheet}>
      {open && <PhysicalCopyForm {...form} />}
    </Sheet>
  );
}

const detailOf = (err: unknown, fallback: string) => (err as { detail?: string } | null)?.detail ?? fallback;

export interface PhysicalCopyDrawerProps {
  libraryId: string | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side: 'bottom' | 'right';
  /** the copy to edit; none: add a record */
  item?: PhysicalCopyItem | null;
  returnFocus?: RefObject<HTMLElement | null> | undefined;
  /** adding from the scanner: the barcode it read, and what its lookup answered */
  initialBarcode?: string | undefined;
  initialLookup?: BarcodeLookupView | null | undefined;
}

export function PhysicalCopyDrawer({ libraryId, open, onOpenChange, side, item, returnFocus, initialBarcode, initialLookup }: PhysicalCopyDrawerProps) {
  const add = useAddPhysicalCopy(libraryId);
  const update = useUpdatePhysicalCopy(libraryId);
  const lookup = useBarcodeLookup(libraryId);
  const localLookup = useBarcodeLookup(libraryId, { remote: false });
  const [error, setError] = useState<string | null>(null);
  // the same record was added a moment ago: the owner's next Add is a second copy, not a retry
  const [secondCopy, setSecondCopy] = useState(false);
  // a fresh form each time it opens (the sheet mounts the form only while open)
  useEffect(() => {
    if (!open) return;
    setError(null);
    lookup.reset();
    localLookup.reset();
    setSecondCopy(false);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const identityEditable = !item || item.source?.local === true;
  const close = () => onOpenChange(false);
  const submit = (draft: PhysicalCopyDraft, pick: PressingPick | null) => {
    setError(null);
    if (item) {
      update.mutate({ itemId: item.id, ...patchBody(draft, draftOf(item), identityEditable, item.source?.relayed === true) }, {
        onSuccess: (res) => { close(); showToast({ message: res.pushQueued ? 'Saved. Sending the notes to Discogs.' : 'Saved' }); },
        onError: (err) => setError(detailOf(err, 'Not saved. Try again.')),
      });
      return;
    }
    add.mutate({ ...addBody(draft, pick), ...(secondCopy ? { anotherCopy: true } : {}) }, {
      onSuccess: (res) => {
        if (!res.created) {
          setSecondCopy(true);
          setError('This record was added a moment ago. Press Add again to keep a second copy with these details.');
          return;
        }
        setSecondCopy(false);
        close();
        showToast({ message: `Added ${draft.title.trim() || 'the record'} to your shelf` });
      },
      onError: (err) => setError(detailOf(err, 'The record could not be added.')),
    });
  };

  return (
    <PhysicalCopySheet open={open} onOpenChange={onOpenChange} side={side} returnFocus={returnFocus}
      form={{
        mode: item ? 'edit' : 'add',
        identityEditable,
        discogsCopy: !!item && !item.source?.local && !item.source?.relayed,
        linkedApp: item?.source?.relayed === true,
        formatLabel: item?.format,
        initial: initialDraft(item, initialBarcode),
        ...(item ? {} : {
          // the library answers at once; the pressings follow when MusicBrainz and Discogs do
          lookup: {
            pending: localLookup.isPending || (lookup.isPending && !localLookup.data),
            remotePending: lookup.isPending && !!localLookup.data,
            view: addLookupView(lookup.data, localLookup.data, initialLookup),
            error: lookup.error ? detailOf(lookup.error, 'MusicBrainz and Discogs did not answer. Try again.') : localLookup.error ? detailOf(localLookup.error, 'The lookup did not answer. Try again.') : null,
          },
          onLookup: (code: string) => { localLookup.mutate(code); lookup.mutate(code); },
        }),
        onSubmit: submit,
        onCancel: close,
        saving: add.isPending || update.isPending,
        error,
      }}
    />
  );
}
