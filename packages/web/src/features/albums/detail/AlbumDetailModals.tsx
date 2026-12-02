/**
 * Lazy-loaded drawers, sheets, and bulk-edit modals owned by `AlbumDetailPage`.
 */
import { lazy, Suspense, type RefObject } from 'react';
import type { AlbumMoveView } from '@tagave/shared';
import { PickBar, type InspectorSelection, type MaintenanceInspectorProps } from '../../care/MaintenanceInspector';
import { BulkTagEditor, type EditScopeOption } from '../BulkTagEditor';
import type { AlbumMenuModel } from './albumActions';
import type { AlbumInfoTab, AlbumSummary } from './AlbumMenu';

// The drawers (Base UI Drawer) load when one first opens: their own chunk.
const AlbumActionsSheet = lazy(() => import('./AlbumSheets').then((m) => ({ default: m.AlbumActionsSheet })));
const AlbumInfoSheet = lazy(() => import('./AlbumSheets').then((m) => ({ default: m.AlbumInfoSheet })));
const SplitSheet = lazy(() => import('../SplitSheet').then((m) => ({ default: m.SplitSheet })));
const TagSheet = lazy(() => import('../TagSheet').then((m) => ({ default: m.TagSheet })));
const MoveSheet = lazy(() => import('../MoveSheet').then((m) => ({ default: m.MoveSheet })));
const MaintenanceSheet = lazy(() => import('../../care/MaintenanceSheet').then((m) => ({ default: m.MaintenanceSheet })));
const AddToPlaylistSheet = lazy(() => import('../../player/TrackDrawer').then((m) => ({ default: m.AddToPlaylistSheet })));

export type AlbumSheetKind = 'actions' | 'info' | 'playlist' | 'tag' | null;

export interface AlbumDetailModalsProps {
  albumId: string;
  libraryId: string | undefined;
  title: string | null;
  artistLine: string;
  coverUrl: string | null;
  drawer: boolean;
  canCare: boolean;
  canSplit: boolean;
  playlistsOn: boolean;
  maintenance: boolean;
  sidebar: boolean;
  selection: InspectorSelection | null;
  editingTags: boolean;
  onCloseEditingTags: () => void;
  editScopes: EditScopeOption[];
  splitOpen: boolean;
  onSplitOpenChange: (open: boolean) => void;
  moveOpen: boolean;
  onMoveOpenChange: (open: boolean) => void;
  moveIds: string[];
  onMoved: (view: AlbumMoveView) => void;
  sheetsWanted: boolean;
  sheet: AlbumSheetKind;
  onSheetChange: (sheet: AlbumSheetKind) => void;
  opener: RefObject<HTMLElement | null>;
  sheetSummary: AlbumSummary;
  menuModel: AlbumMenuModel;
  infoTabs: AlbumInfoTab[];
  infoTab: string;
  fixWanted: boolean;
  fixOpen: boolean;
  onFixOpenChange: (open: boolean) => void;
  fixOpener: RefObject<HTMLElement | null>;
  inspectorProps: Omit<MaintenanceInspectorProps, 'variant'>;
}

export function AlbumDetailModals({
  albumId,
  libraryId,
  title,
  artistLine,
  coverUrl,
  drawer,
  canCare,
  canSplit,
  playlistsOn,
  maintenance,
  sidebar,
  selection,
  editingTags,
  onCloseEditingTags,
  editScopes,
  splitOpen,
  onSplitOpenChange,
  moveOpen,
  onMoveOpenChange,
  moveIds,
  onMoved,
  sheetsWanted,
  sheet,
  onSheetChange,
  opener,
  sheetSummary,
  menuModel,
  infoTabs,
  infoTab,
  fixWanted,
  fixOpen,
  onFixOpenChange,
  fixOpener,
  inspectorProps,
}: AlbumDetailModalsProps) {
  return (
    <>
      {/* the songs picked, below 1024px: "2 · Move… · Delete · ✕" floats over the tracks */}
      {selection && !sidebar && <PickBar selection={selection} />}
      {editingTags && libraryId && (
        <BulkTagEditor
          libraryId={libraryId}
          scopes={editScopes}
          title={`Set album values · ${title ?? 'this album'}`}
          onClose={onCloseEditingTags}
        />
      )}
      {/* Whole album in one file: the cut points and Split (owner) */}
      {canSplit && splitOpen && (
        <Suspense fallback={null}>
          <SplitSheet
            open={splitOpen}
            onOpenChange={onSplitOpenChange}
            libraryId={libraryId}
            albumId={albumId}
            title={title ?? 'This album'}
            artist={artistLine}
            coverUrl={coverUrl}
            side={drawer ? 'bottom' : 'right'}
          />
        </Suspense>
      )}
      {/* Maintenance: the picked songs into another album's folder (owner) */}
      {canSplit && moveOpen && (
        <Suspense fallback={null}>
          <MoveSheet
            open={moveOpen}
            onOpenChange={onMoveOpenChange}
            libraryId={libraryId}
            albumId={albumId}
            trackIds={moveIds}
            artist={artistLine}
            side={drawer ? 'bottom' : 'right'}
            onMoved={onMoved}
          />
        </Suspense>
      )}
      {/* the drawers, loaded the first time one opens */}
      {sheetsWanted && (
        <Suspense fallback={null}>
          {/* ⋮ on a phone or tablet: the album's drawer */}
          {drawer && (
            <AlbumActionsSheet
              open={sheet === 'actions'}
              onOpenChange={(open) => onSheetChange(open ? 'actions' : null)}
              returnFocus={opener}
              summary={sheetSummary}
              model={menuModel}
            />
          )}
          {/* Add to playlist… from the album's ⋮ */}
          {playlistsOn && (
            <AddToPlaylistSheet
              open={sheet === 'playlist'}
              onOpenChange={(open) => onSheetChange(open ? 'playlist' : null)}
              returnFocus={opener}
              source={{ albumId }}
              side={drawer ? 'bottom' : 'right'}
            />
          )}
          {/* Tag: a new plan with the defaults, from "Tag…" in ⋮ and Fix tags */}
          {canCare && libraryId && sheet === 'tag' && (
            <TagSheet
              open
              onOpenChange={(open) => onSheetChange(open ? 'tag' : null)}
              returnFocus={opener}
              libraryId={libraryId}
              albums={{ ids: [albumId], labels: { [albumId]: `${artistLine} · ${title ?? 'Untitled'}` } }}
              side={drawer ? 'bottom' : 'right'}
            />
          )}
          {/* Album info (About, Reviews): from "Album info" in ⋮ and from More */}
          <AlbumInfoSheet
            open={sheet === 'info'}
            onOpenChange={(open) => onSheetChange(open ? 'info' : null)}
            returnFocus={opener}
            summary={sheetSummary}
            tabs={infoTabs}
            initialTab={infoTab}
            side={drawer ? 'bottom' : 'right'}
          />
        </Suspense>
      )}
      {/* Maintenance below 1024px: the inspector's groups in a sheet, from the "To fix" row */}
      {maintenance && !sidebar && fixWanted && (
        <Suspense fallback={null}>
          <MaintenanceSheet {...inspectorProps} open={fixOpen} onOpenChange={onFixOpenChange} returnFocus={fixOpener} />
        </Suspense>
      )}
    </>
  );
}
