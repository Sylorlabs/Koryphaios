import { describe, it, expect } from 'vitest';
import { planPhysicalFit, canResumeInput, type ResizeCapability } from './physical-fit';
const cap: ResizeCapability = {
  supported: true,
  sessionId: 'selected-fixture',
  unit: 'logical-point',
  min: { width: 300, height: 200 },
  max: { width: 1800, height: 1200 },
};
describe('physical fit planning, no native OS transport', () => {
  it('defaults a panel-sized target when it fits', () => {
    expect(planPhysicalFit('fit', { width: 900, height: 600 }, cap)).toEqual({
      kind: 'resize',
      sessionId: 'selected-fixture',
      size: { width: 900, height: 600 },
    });
  });
  it('shrinks both dimensions together to host max', () => {
    expect(planPhysicalFit('fit', { width: 2400, height: 1800 }, cap)).toEqual({
      kind: 'resize',
      sessionId: 'selected-fixture',
      size: { width: 1600, height: 1200 },
    });
  });
  it('enlarges both dimensions together to host min', () => {
    expect(planPhysicalFit('fit', { width: 150, height: 100 }, cap)).toEqual({
      kind: 'resize',
      sessionId: 'selected-fixture',
      size: { width: 300, height: 200 },
    });
  });
  it('refuses an impossible aspect', () => {
    expect(planPhysicalFit('fit', { width: 10000, height: 100 }, cap).kind).toBe('preview');
  });
  it('keeps actual mode unchanged even with resize capability', () => {
    expect(planPhysicalFit('actual', { width: 900, height: 600 }, cap)).toEqual({ kind: 'actual' });
  });
  it('fails closed without host permission', () => {
    expect(
      planPhysicalFit(
        'fit',
        { width: 900, height: 600 },
        { supported: false, reason: 'Permission required' },
      ),
    ).toEqual({ kind: 'preview', reason: 'Permission required' });
  });
  it.each([0, NaN, Infinity, -1])('rejects invalid geometry %s', (width) => {
    expect(planPhysicalFit('fit', { width, height: 600 }, cap).kind).toBe('preview');
  });
  it('requires the correct current-session frame after a resize', () => {
    const ack = { sessionId: 'selected-fixture', revision: 3, size: { width: 900, height: 600 } };
    expect(canResumeInput('selected-fixture', ack, 3, ack)).toBe(true);
    expect(canResumeInput('different-window', ack, 3, ack)).toBe(false);
    expect(canResumeInput('selected-fixture', ack, 4, ack)).toBe(false);
    expect(canResumeInput('selected-fixture', ack, 3, { ...ack, revision: 2 })).toBe(false);
    expect(
      canResumeInput('selected-fixture', ack, 3, { ...ack, size: { width: 1200, height: 800 } }),
    ).toBe(false);
  });
});
