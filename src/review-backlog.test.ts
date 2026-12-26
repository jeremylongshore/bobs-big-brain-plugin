import { describe, expect, it } from 'vitest';
import { decidingRules, ruleSentence, summarizeBacklog } from './review-backlog.js';

const evaluations = [
  { ruleId: 'r-secret', ruleType: 'secret_detection', reason: 'matched PRIVATE-TEXT' },
  { ruleId: 'r-rel', ruleType: 'relevance_score', reason: 'low' },
];

describe('decidingRules', () => {
  it('names only the rejecting rule when a flag also fired', () => {
    const evidence = { evaluations, rejectedBy: 'r-secret', flaggedBy: ['r-rel'] };
    expect(decidingRules('rejected', evidence)).toEqual(['secret_detection']);
  });

  it('names every flagging rule once, and never its reason text', () => {
    const evidence = { evaluations, flaggedBy: ['r-rel', 'r-secret', 'r-rel'] };
    const rules = decidingRules('flagged', evidence);
    expect(rules).toEqual(['relevance_score', 'secret_detection']);
    expect(JSON.stringify(rules)).not.toContain('PRIVATE-TEXT');
  });

  it('falls back to the rule id when the gate recorded no evaluation', () => {
    expect(
      decidingRules('flagged', { evaluations: [], flaggedBy: ['registrar_mcp_review_required'] }),
    ).toEqual(['registrar_mcp_review_required']);
    expect(decidingRules('flagged', undefined)).toEqual([]);
  });
});

describe('ruleSentence', () => {
  it('counts candidates per rule, most frequent first, rejections before flags', () => {
    expect(
      ruleSentence([
        { candidateId: 'a', outcome: 'flagged', rules: ['trust_level', 'relevance_score'] },
        { candidateId: 'b', outcome: 'flagged', rules: ['relevance_score'] },
        { candidateId: 'c', outcome: 'rejected', rules: ['secret_detection'] },
      ]),
    ).toBe(' Rejected by secret_detection (1). Flagged by relevance_score (2), trust_level (1).');
  });

  it('says nothing when there is nothing to name', () => {
    expect(ruleSentence(undefined)).toBe('');
    expect(ruleSentence([{ candidateId: 'a', outcome: 'flagged', rules: [] }])).toBe('');
  });
});

describe('summarizeBacklog', () => {
  const now = new Date('2026-12-26T12:00:00Z');

  it('reports zero without an age when nothing is waiting', () => {
    expect(summarizeBacklog([], [], now)).toEqual({ inbox: 0, quarantined: 0 });
  });

  it('takes the oldest instant across both queues, not the lowest string', () => {
    const early = '2026-12-20T01:00:00+05:00'; // 2026-12-19T20:00Z
    expect(
      summarizeBacklog([{ capturedAt: '2026-12-20T00:00:00Z' }], [{ capturedAt: early }], now),
    ).toEqual({ inbox: 1, quarantined: 1, oldestCapturedAt: early, oldestDays: 6 });
  });

  it('never reports a negative age for a capture stamped in the future', () => {
    expect(summarizeBacklog([{ capturedAt: '2026-12-27T00:00:00Z' }], [], now).oldestDays).toBe(0);
  });
});
