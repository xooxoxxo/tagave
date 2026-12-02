import { PAUSED_OFFLINE_STAGE } from '@tagave/shared';
import { statusTone, type BadgeTone } from '../../ui/primitives/Badge';
import { PAUSED_OFFLINE_HELP } from '../../lib/format/offlinePaused';

const WAITING_LABEL = 'Waiting for the music folder';
const WAITING_HELP = 'tagave writes these tags when the folder is back. Nothing is lost.';

export interface PlanStatusView {
  label: string;
  tone: BadgeTone;
  allFailed: boolean;
  /** what the status means, behind a "?"; only for the offline music folder's statuses */
  help?: string;
}

/**
 * The status a plan shows. The worker parks a finished apply with any failed
 * file as partially_failed; when not one file was written that reads as
 * "failed", which is what it is. 'waiting': its music folder is offline and
 * the apply waits for it. A plan paused because its split was cut off by the
 * offline folder (stats.lastError) gets the split's help.
 */
export function planStatusView(
  status: string,
  progress?: Record<string, number | undefined> | null,
  lastError?: string | null,
): PlanStatusView {
  const applied = progress?.['applied'] ?? 0;
  const failed = progress?.['failed'] ?? 0;
  if (status === 'partially_failed' && progress && applied === 0 && failed > 0) {
    return { label: 'failed', tone: 'danger', allFailed: true };
  }
  if (status === 'waiting') return { label: WAITING_LABEL, tone: statusTone(status), allFailed: false, help: WAITING_HELP };
  const view: PlanStatusView = { label: status.replaceAll('_', ' '), tone: statusTone(status), allFailed: false };
  if (status === 'paused' && lastError === PAUSED_OFFLINE_STAGE) view.help = PAUSED_OFFLINE_HELP;
  return view;
}

/**
 * The plan header's run buttons: Pause and Cancel while it applies or waits
 * for its music folder (the API takes both for 'waiting'), Resume and Cancel
 * while paused. None while an apply task's line carries its own actions.
 */
export function planRunButtons(status: string, hasApplyTask: boolean): 'pause' | 'resume' | null {
  if (hasApplyTask) return null;
  if (status === 'applying' || status === 'waiting') return 'pause';
  if (status === 'paused') return 'resume';
  return null;
}

/**
 * The tone of a paused plan's "The last run stopped early" line. Paused for
 * the offline music folder, the apply task's line already says so with its
 * help and Continue, so the line is left out (null); with no task line it is
 * one quiet line. Any other stop is a danger line.
 */
export function pausedNoticeTone(lastError: string, taskLineShown: boolean): 'danger' | 'info' | null {
  if (lastError !== PAUSED_OFFLINE_STAGE) return 'danger';
  return taskLineShown ? null : 'info';
}

/** The toast after Apply: only when the plan's music folder is offline and the apply waits for it. */
export function applyToast(response: { waiting?: boolean } | undefined): string | null {
  return response?.waiting ? 'Queued. tagave writes the tags when the music folder is back.' : null;
}

/** Extensions whose tags are ID3 frames: only these care about the ID3 version. */
const ID3_FORMATS = new Set(['mp3', 'wav', 'aif', 'aiff', 'dsf', 'dff']);

export function planUsesId3(formats: readonly string[] | undefined): boolean {
  return (formats ?? []).some((f) => ID3_FORMATS.has(f.toLowerCase()));
}

type DiffValue = string | string[] | null | undefined;

const blank = (v: DiffValue) =>
  v === null || v === undefined || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0);

/**
 * What one diff row does, in words: a value where the file had none is an
 * "add" whatever the policy that chose it, not a change from "".
 */
export function diffRowKind(d: { before: DiffValue; after: DiffValue; reason: string }): string {
  if (d.reason === 'locked') return 'locked';
  if (d.reason === 'revert') return 'revert';
  if (blank(d.before) && !blank(d.after)) return 'add';
  return d.reason.replace('policy:', '');
}

/** A diff cell: nothing (missing or blank) shows as (empty). */
export function diffValueText(v: DiffValue): string {
  if (blank(v)) return '(empty)';
  return Array.isArray(v) ? v.join('; ') : (v as string);
}
