import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import ProtoMore from './proto/ProtoMore';

const todo = (extra: Record<string, unknown>) => renderToStaticMarkup(<ProtoMore page="todo" v={{ isTodo: true, tShowDesc: true, tDesc: 'A car in a lane', tCam: [], tTags: [], tNotes: [], tComps: [], ...extra }} />);

describe('To do: accept an AI description', () => {
  it('shows the suggestion with Accept and Reject, without a separate Use suggestion step', () => {
    const html = todo({ useDesc: null, tSaveLabel: 'Accept', tReject: () => {} });
    expect(html).toContain('A car in a lane');
    expect(html).toContain('>Reject</button>');
    expect(html).toContain('>Accept</span>');
    expect(html).not.toContain('Use suggestion');
  });
  it('keeps Save & next and Use suggestion for a description the person writes', () => {
    const html = todo({ useDesc: () => {} });
    expect(html).toContain('Save &amp; next');
    expect(html).toContain('Use suggestion');
    expect(html).not.toContain('>Reject</button>');
  });
});

describe('To do: remove the photo', () => {
  it('shows a red Remove… beside Skip on every task card', () => {
    const html = todo({ removeTodo: () => {} });
    expect(html).toMatch(/>Skip<\/span><button[^>]*title="Move to Recently removed"[^>]*color:var\(--danger\)[^>]*>.*Warning.*Remove…<\/button>/);
    expect(todo({ removeTodo: () => {}, tReject: () => {}, tSaveLabel: 'Accept' })).toContain('Remove…');
  });
  it('shows Hide in its place for a photo in a protected shoot', () => {
    const html = todo({ removeTodo: null, hideTodo: <button>Hide</button> });
    expect(html).toContain('>Hide</button>');
    expect(html).not.toContain('Remove…');
  });
});
