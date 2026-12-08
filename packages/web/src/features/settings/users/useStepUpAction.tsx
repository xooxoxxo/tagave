/**
 * Run a sensitive action; when the API answers "Step-up required", ask the
 * person to confirm it is them (StepUpDialog) and run it again.
 *
 *   const { run, dialog } = useStepUpAction();
 *   await run('Invite deniz@example.com', () => invite.mutateAsync(body));
 *   return <>{…}{dialog}</>;
 *
 * An optional AbortSignal closes the dialog, as Cancel does.
 */
import { useCallback, useState, type ReactNode } from 'react';
import type { StepUpMethod } from '@tagave/shared';
import { StepUpDialog } from '../../../app/access/StepUpDialog';
import { getStepUp } from '../../../lib/auth/stepUp';

interface Pending {
  action: string;
  methods: StepUpMethod[];
  oidcName: string | null;
  done: () => void;
  cancel: () => void;
}

export function isStepUpRequired(err: unknown): boolean {
  const e = err as { status?: number; title?: string } | null;
  return e?.status === 403 && e.title === 'Step-up required';
}

/** `reprove`: the action needs a re-verification in this session; a recent sign-in is not enough (the login service's popup is waited for). */
export function useStepUpAction({ reprove = false }: { reprove?: boolean } = {}): { run: <T>(action: string, fn: () => Promise<T>, signal?: AbortSignal) => Promise<T | undefined>; dialog: ReactNode } {
  const [pending, setPending] = useState<Pending | null>(null);

  const run = useCallback(async <T,>(action: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (err) {
      if (!isStepUpRequired(err)) throw err;
      const status = await getStepUp();
      if (signal?.aborted) return undefined;
      const confirmed = await new Promise<boolean>((resolve) => {
        signal?.addEventListener('abort', () => resolve(false), { once: true });
        setPending({ action, methods: status.methods, oidcName: status.oidcName ?? null, done: () => resolve(true), cancel: () => resolve(false) });
      });
      setPending(null);
      return confirmed ? fn() : undefined;
    }
  }, []);

  const dialog = pending ? (
    <StepUpDialog action={pending.action} methods={pending.methods} oidcName={pending.oidcName} reprove={reprove} onDone={pending.done} onCancel={pending.cancel} />
  ) : null;
  return { run, dialog };
}
