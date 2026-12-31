import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MarkdownRenderer } from '../../src/components/MarkdownRenderer';
import { decodeGroundingTarget } from '../../src/lib/grounding-patterns';

// Chat history is restored from sessionStorage after a reload, so a message
// that cannot render would break the app again on every reload (#432).
describe('MarkdownRenderer with a malformed grounding link', () => {
  afterEach(cleanup);

  it.each(['code-ref', 'node-ref'])(
    'renders a %s link whose target is not valid percent-encoding',
    (scheme) => {
      render(<MarkdownRenderer content={`see [broken](${scheme}:%E0%A4%A) here`} />);

      expect(screen.getByText('broken')).toBeTruthy();
    },
  );

  // RightPanel's onLinkClick decodes the href it is handed with
  // decodeGroundingTarget. react-markdown normalizes the href first, and what
  // arrives is still not decodable, so the click path must not throw on it.
  it.each(['code-ref', 'node-ref'])(
    'hands a malformed %s link to onLinkClick in a form the decoder accepts',
    (scheme) => {
      const onLinkClick = vi.fn();
      render(
        <MarkdownRenderer
          content={`see [broken](${scheme}:%E0%A4%A) here`}
          onLinkClick={onLinkClick}
        />,
      );

      fireEvent.click(screen.getByText('broken'));

      expect(onLinkClick).toHaveBeenCalledTimes(1);
      const href: string = onLinkClick.mock.calls[0][0];
      expect(href.startsWith(`${scheme}:`)).toBe(true);
      const target = href.slice(`${scheme}:`.length);
      expect(() => decodeURIComponent(target)).toThrow(URIError);
      expect(decodeGroundingTarget(target)).toBe(target);
    },
  );
});

// RightPanel's click handler decodes the href it receives with this helper, so
// a malformed link must not throw there either.
describe('decodeGroundingTarget', () => {
  it('decodes a valid percent-encoded target', () => {
    expect(decodeGroundingTarget('Class%3AMy%20View')).toBe('Class:My View');
  });

  it.each(['%E0%A4%A', 'src/a%ZZ.ts', '%'])(
    'returns %s as written when it is not valid percent-encoding',
    (target) => {
      expect(decodeGroundingTarget(target)).toBe(target);
    },
  );
});
