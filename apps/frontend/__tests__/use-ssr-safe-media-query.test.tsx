import { describe, it, expect, vi, afterEach } from 'vitest';
import { render } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { useSSRSafeMediaQuery } from '@/app/lib/utils';

// Deterministic matchMedia stub; the hook calls window.matchMedia directly, so the stub is consulted.
function stubMatchMedia(matches: boolean) {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

function TestComponent({ log }: { log: boolean[] }) {
  const matches = useSSRSafeMediaQuery('(min-width: 1024px)');
  log.push(matches);
  return null;
}

describe('useSSRSafeMediaQuery', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reflects a real match on the client', () => {
    stubMatchMedia(true);
    const log: boolean[] = [];
    render(<TestComponent log={log} />);

    expect(log[log.length - 1]).toBe(true);
  });

  it('reflects a real non-match on the client', () => {
    stubMatchMedia(false);
    const log: boolean[] = [];
    render(<TestComponent log={log} />);

    expect(log[log.length - 1]).toBe(false);
  });

  it('never touches window.matchMedia on the server snapshot, even when matchMedia is unavailable', () => {
    // No window.matchMedia, as in SSR: getServerSnapshot is a hardcoded `false`, which prevents the hydration mismatch.
    const original = window.matchMedia;
    // @ts-expect-error -- deliberately simulating an environment with no matchMedia
    delete window.matchMedia;

    expect(() => renderToString(<TestComponent log={[]} />)).not.toThrow();

    window.matchMedia = original;
  });
});
