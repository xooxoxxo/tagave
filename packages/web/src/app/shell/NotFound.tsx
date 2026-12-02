/**
 * Not found, in the app frame: an unknown address (the router's catch-all)
 * and an album, plan or artist id the API answers 404 for. A title and one
 * link back — never "Loading…" for good, never a bare page.
 */
import { Link } from '@tanstack/react-router';
import { PageShell } from '../../ui/primitives';
import { isNotFound, shouldRetryQuery } from '../../lib/api/query-client';

export { isNotFound, shouldRetryQuery };

export function NotFoundPage({ title = 'Not found', to = '/', label = 'Back to Home' }: { title?: string; to?: string; label?: string }) {
  return (
    // `back`: a detail-page header, so the heading also shows on a phone
    // (a top-level page's heading is hidden there, and no route names this one)
    <PageShell title={title} back barTitle={null}>
      <p role="alert"><Link to={to}>{label}</Link></p>
    </PageShell>
  );
}
