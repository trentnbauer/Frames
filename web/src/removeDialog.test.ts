import { describe, expect, it, vi } from 'vitest';
import { Logic as PhotoLogic } from './proto/ProtoPhoto.logic';
import { Logic as ReviewLogic } from './proto/ProtoReview.logic';

// Removing is one choice: the dialog says what happens to the file, and offers no separate way to delete it.
describe('remove dialogs', () => {
  for (const [name, L] of [['photo', PhotoLogic], ['review', ReviewLogic]] as const) {
    it(`${name}: offers only removal from Frames, says when Frames deletes its own copy, and what is never touched`, () => {
      const logic = new L();
      logic.props = { onDelete: vi.fn(), inComps: [], tags: [] };
      const v: any = logic.renderVals();
      const opts = v?.delOpts ?? [];
      expect(opts).toHaveLength(1);
      expect(opts[0].label).toBe('Remove from Frames');
      expect(opts[0].hint).toMatch(/won’t be imported again.*deletes its own copy.*library folders.*aren’t touched/);
      expect(JSON.stringify(opts)).not.toMatch(/trash/i);
    });
  }
});
