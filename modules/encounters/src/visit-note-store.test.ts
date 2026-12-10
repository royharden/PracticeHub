import { describe, expect, it } from 'vitest';

import { visitStage } from './visit-note-store.js';

describe('visitStage', () => {
  it('checks the patient in when the visit opens and marks them seen only once the note is signed', () => {
    expect(visitStage(null)).toBe('checked-in');
    expect(visitStage('proposal-draft')).toBe('checked-in');
    expect(visitStage('signed-in-authority')).toBe('seen');
  });
});
