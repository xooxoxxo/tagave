import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { SystemCheckList } from './SystemCheckList';

describe('SystemCheckList', () => {
  it('shows a command in backticks as code, not with the backticks (QA Q-38)', () => {
    const html = renderToStaticMarkup(<SystemCheckList checks={[{ id: 'disk', title: 'disk', status: 'warn', remediation: 'Run `df -h` to see what fills it.' }]} />);
    expect(html).toContain('Run <code>df -h</code> to see what fills it.');
    expect(html).not.toContain('`');
  });

  it('shows the fix\'s docs link as How to, not as a bare address', () => {
    const html = renderToStaticMarkup(<SystemCheckList checks={[{ id: 'workerHeartbeat', title: 'w', status: 'fail', remediation: 'Run `docker compose up -d` in the tagave folder. https://tagave.app/docs/operations/#no-worker-is-running' }]} />);
    expect(html).toMatch(/in the tagave folder\. <a href="https:\/\/tagave\.app\/docs\/operations\/#no-worker-is-running" target="_blank" rel="noreferrer">How to<\/a>/);
    expect(html).not.toContain('>https://');
  });

  it('names the disk check plainly', () => {
    const html = renderToStaticMarkup(<SystemCheckList checks={[{ id: 'disk', title: 'disk', status: 'warn' }]} />);
    expect(html).toContain('Disk space');
  });
});
