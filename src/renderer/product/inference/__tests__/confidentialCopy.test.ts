import { describe, expect, it } from 'vitest';
import type { PoolExclusion } from '../../../../shared/types/confidentialState';
import {
  CONFIDENTIAL_COPY,
  exclusionText,
  formatLastThirtyDays,
  formatTurnCost,
} from '../confidentialCopy';

const ctx = { level: 'C' as const, floor: 'B' as const, precision: 'fp4' as const, lowestPrecision: 'fp8' as const };

describe('exclusionText', () => {
  it('names the level and the minimum for a provider below it', () => {
    expect(exclusionText('below-level', ctx)).toBe('Level C is below your minimum, B.');
  });

  it('names the precision and the lowest one allowed', () => {
    expect(exclusionText('precision', ctx)).toBe('Runs at fp4, below your lowest precision, fp8.');
    expect(exclusionText('precision', { ...ctx, precision: null })).toBe('Runs below your lowest precision, fp8.');
  });

  it('uses the prototype’s sentences for not added and unstated precision', () => {
    expect(exclusionText('not-added', ctx)).toBe('Not added. Pools only use providers you add.');
    expect(exclusionText('precision-unstated', ctx)).toBe('Doesn’t state its precision, and your pool only takes stated ones.');
  });

  it('tells the user to enter a key again when it can’t be read', () => {
    expect(exclusionText('key-unavailable', ctx)).toBe(
      'Boundary can’t read the key you stored for it. Remove it and add it again with its key.'
    );
  });

  it('says when an added provider doesn’t offer the model', () => {
    expect(exclusionText('model-not-offered', ctx)).toBe('Doesn’t offer this model.');
  });

  it('has a sentence for every reason', () => {
    const reasons: PoolExclusion[] = [
      'not-added',
      'below-level',
      'precision',
      'precision-unstated',
      'no-price',
      'no-tools',
      'context',
      'input-types',
      'key-unavailable',
      'no-balance',
      'rate-limited',
      'attestation-failed',
      'unhealthy',
      'model-not-offered',
    ];
    for (const reason of reasons) expect(exclusionText(reason, ctx)).toMatch(/\.$/);
  });
});

describe('formatTurnCost', () => {
  it('shows three decimals under ten cents and two above', () => {
    expect(formatTurnCost(0.015)).toBe('$0.015');
    expect(formatTurnCost(0.17)).toBe('$0.17');
  });
});

describe('formatLastThirtyDays', () => {
  it('counts turns and reads the cost as about, or under a cent', () => {
    expect(formatLastThirtyDays(1, 0.61)).toBe('1 turn · about $0.61');
    expect(formatLastThirtyDays(41, 0.61)).toBe('41 turns · about $0.61');
    expect(formatLastThirtyDays(3, 0.004)).toBe('3 turns · under $0.01');
    expect(formatLastThirtyDays(0, 0)).toBe('0 turns · about $0.00');
  });
});

describe('a provider below its catalog level', () => {
  it('says on its Settings row why, and when it returns', () => {
    expect(CONFIDENTIAL_COPY.levelCap('unreviewed-release', 'A')).toBe(
      'Running an update Boundary hasn’t reviewed yet. Hardware checked; the code inside isn’t. Back to level A once Boundary reviews it.'
    );
  });

  it('says in a private stop why it is at its level for now', () => {
    expect(CONFIDENTIAL_COPY.privateStop.levelCap('unreviewed-release', 'Privatemode', 'B')).toBe(
      'Privatemode is running an update Boundary hasn’t reviewed, so it’s level B for now.'
    );
  });

  it('names the move to another provider', () => {
    expect(CONFIDENTIAL_COPY.tookOver('P', 'below-level')).toBe('P took over: running an update Boundary hasn’t reviewed');
  });

  it('marks a change of level in a chat, down and back, saying why only when a check gave a reason', () => {
    const capped = { level: 'B' as const, levelCapReason: 'unreviewed-release' as const };
    expect(CONFIDENTIAL_COPY.levelChanged('Privatemode', capped, { level: 'A' })).toBe(
      'Privatemode dropped to level B: it’s running an update Boundary hasn’t reviewed yet.'
    );
    expect(CONFIDENTIAL_COPY.levelChanged('Privatemode', { level: 'A' }, capped)).toBe('Privatemode is back to level A.');
    expect(CONFIDENTIAL_COPY.levelChanged('Tinfoil', { level: 'A' }, { level: 'B' })).toBe('Tinfoil is level A now.');
    expect(CONFIDENTIAL_COPY.levelChanged('Tinfoil', { level: 'C' }, { level: 'B' })).toBe('Tinfoil is level C now.');
    expect(CONFIDENTIAL_COPY.levelChanged('Privatemode', { level: 'A' }, { level: 'A' })).toBeNull();
  });
});

describe('the private project stop', () => {
  it('names the project’s level, and the model when no added provider carries it', () => {
    expect(CONFIDENTIAL_COPY.privateStop.title('A')).toBe('No provider you’ve added meets this project’s level A.');
    expect(CONFIDENTIAL_COPY.privateStop.noneAdded('Qwen 3.8 27B')).toBe('You haven’t added a provider that carries Qwen 3.8 27B.');
  });
});

describe('a failed hardware check', () => {
  it('says a release waits for review, and that the provider comes back by itself', () => {
    expect(CONFIDENTIAL_COPY.problem('attestation-failed', 'Privatemode', null, true)).toEqual({
      label: 'Waiting for review',
      tone: 'warn',
      text: 'Privatemode is running an update that changed its hardware settings. Boundary won’t use it until the change is reviewed. It comes back by itself.',
    });
  });

  it('is a failure otherwise', () => {
    expect(CONFIDENTIAL_COPY.problem('attestation-failed', 'Privatemode', null)).toEqual({
      label: 'Check failed',
      tone: 'bad',
      text: 'Privatemode’s hardware check failed. It isn’t used until a check passes. Nothing was sent.',
    });
  });
});
