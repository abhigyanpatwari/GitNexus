import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { MarkdownRenderer } from '../../src/components/MarkdownRenderer';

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
});
