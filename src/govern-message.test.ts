import { describe, expect, it } from 'vitest';
import { formatGovernMessage, isIdle } from './govern-message.js';

const zeros = {
  intake: {
    disclosureRejectedCandidates: 0,
    tamperedFiles: 0,
    admissionRejectedFiles: 0,
  },
  ingested: 0,
  processed: 0,
  promoted: 0,
  rejected: 0,
  flagged: 0,
  duplicates: 0,
  quarantined: 0,
  skipped: 0,
  indexUpdated: true,
};

describe('formatGovernMessage', () => {
  it('idle describes observed activity without claiming an empty spool', () => {
    const msg = formatGovernMessage(zeros);
    expect(msg).toMatch(/observed in this pass/i);
    expect(msg).not.toMatch(/empty|not a failure/i);
    expect(msg).toMatch(/brain_capture|\/brain-save/);
    // The same text is printed by a server's scheduled `govern`, where nobody can act on it.
    expect(msg).toMatch(/next govern pass/);
    expect(msg).not.toMatch(/run brain_govern again/);
    expect(msg).not.toMatch(/^Governed 0 inbox/);
  });

  it('idle with missing index still mentions qmd', () => {
    const msg = formatGovernMessage({ ...zeros, indexUpdated: false });
    expect(msg).toMatch(/qmd/i);
  });

  it('non-idle keeps the counts summary', () => {
    const msg = formatGovernMessage({
      ...zeros,
      ingested: 2,
      processed: 3,
      promoted: 1,
      rejected: 1,
      flagged: 0,
      duplicates: 1,
      quarantined: 0,
      skipped: 0,
      indexUpdated: true,
    });
    expect(msg).toMatch(/^Governed 3 inbox candidate/);
    expect(msg).toContain('2 newly ingested');
    expect(msg).toContain('1 promoted');
    expect(msg).toContain('1 rejected');
    expect(msg).toContain('1 duplicate');
  });

  it('includes skipped when > 0', () => {
    const msg = formatGovernMessage({
      ...zeros,
      ingested: 0,
      processed: 1,
      promoted: 0,
      rejected: 0,
      flagged: 0,
      duplicates: 0,
      quarantined: 0,
      skipped: 1,
      indexUpdated: true,
    });
    expect(msg).toContain('1 skipped');
    expect(msg).not.toMatch(/not a failure/i);
  });
});

describe('formatGovernMessage — spool observations', () => {
  it.each(['disclosureRejectedCandidates', 'tamperedFiles', 'admissionRejectedFiles'] as const)(
    '%s alone prevents a healthy idle result',
    (field) => {
      const summary = { ...zeros, intake: { ...zeros.intake, [field]: 1 } };
      expect(isIdle(summary)).toBe(false);
      const message = formatGovernMessage(summary);
      expect(message).toContain('Spool intake observed');
      expect(message).toContain('separate from inbox decisions');
      expect(message).toContain('retained raw input');
      expect(message).not.toMatch(/empty|not a failure/);
    },
  );

  it('unavailable intake remains visible alongside completed inbox work', () => {
    for (const processed of [0, 2]) {
      const summary = { ...zeros, processed, intake: null };
      expect(isIdle(summary)).toBe(false);
      expect(formatGovernMessage(summary)).toContain(
        'Spool intake failed; intake counts are unavailable.',
      );
      expect(formatGovernMessage(summary)).toContain(`Governed ${processed} inbox`);
    }
  });
});

describe('formatGovernMessage — export reconcile + index reason', () => {
  const exp = {
    written: 0,
    archived: 3,
    removed: 1,
    unchanged: 40,
    quarantined: 0,
  };

  it('a lifecycle-only run (no inbox activity) is NOT reported as idle', () => {
    const s = { ...zeros, exported: 4, export: exp };
    expect(isIdle(s)).toBe(false);
    const msg = formatGovernMessage(s);
    expect(msg).not.toMatch(/Nothing to govern/);
    expect(msg).toContain('Export reconciled: 0 written, 3 archived, 1 removed (40 unchanged).');
  });

  it('idle with a clean, unchanged export stays idle and adds no export noise', () => {
    const s = {
      ...zeros,
      exported: 0,
      export: { ...exp, archived: 0, removed: 0 },
    };
    expect(isIdle(s)).toBe(true);
    expect(formatGovernMessage(s)).not.toMatch(/Export reconciled/);
  });

  it('reports quarantined export rows and a refused mass-delete', () => {
    const msg = formatGovernMessage({
      ...zeros,
      exported: 1,
      export: {
        ...exp,
        quarantined: 2,
        removalBlocked: { orphans: 90, limit: 50 },
      },
    });
    expect(msg).toContain('2 memory(ies) could not be exported');
    expect(msg).toContain('Refused to remove 90 orphan export file(s)');
    expect(msg).toContain('safety cap of 50');
  });

  it('an export failure is loud, even when otherwise idle', () => {
    const msg = formatGovernMessage({
      ...zeros,
      exportError: 'EACCES: permission denied',
    });
    expect(msg).toContain('Export FAILED: EACCES: permission denied');
  });

  it('surfaces the actionable index error verbatim instead of a generic hint', () => {
    const reason = 'qmd binary not found (searched: PATH, /h/.bun/bin/qmd). Set TEAMKB_QMD_BIN=...';
    const msg = formatGovernMessage({
      ...zeros,
      indexUpdated: false,
      indexError: reason,
    });
    expect(msg).toContain(`Search index NOT refreshed: ${reason}`);
  });

  it('falls back to the generic install hint only when no reason was recorded', () => {
    const msg = formatGovernMessage({ ...zeros, indexUpdated: false });
    expect(msg).toContain('TEAMKB_QMD_BIN');
    expect(msg).toContain('~/.bun/bin');
  });

  it('no index sentence at all when the index refreshed', () => {
    expect(formatGovernMessage({ ...zeros, indexUpdated: true })).not.toMatch(/index/i);
  });
});

describe('formatGovernMessage — human-escalation holds (K6)', () => {
  it('reports held candidates as neither promoted nor dropped', () => {
    const msg = formatGovernMessage({
      ...zeros,
      processed: 2,
      promoted: 1,
      held: 1,
    });
    expect(msg).toContain('1 held');
    expect(msg).toMatch(/on hold for a person to resolve/);
    expect(msg).toMatch(/neither promoted nor dropped/);
  });

  it('names the rules that rejected or flagged candidates', () => {
    const msg = formatGovernMessage({
      ...zeros,
      processed: 1,
      rejected: 1,
      decisions: [{ candidateId: 'a', outcome: 'rejected', rules: ['secret_detection'] }],
    });
    expect(msg).toContain('0 flagged. Rejected by secret_detection (1).');
  });

  it('separates newly flagged candidates from ones still waiting for review', () => {
    const base = { ...zeros, processed: 21, promoted: 16, flagged: 5 };
    expect(formatGovernMessage({ ...base, flaggedEarlier: 4 })).toContain(
      '5 flagged (1 new, 4 still waiting for review)',
    );
    expect(formatGovernMessage({ ...base, flaggedEarlier: 0 })).toMatch(/5 flagged\./);
  });

  it('reports a full hold queue and expired holds', () => {
    const msg = formatGovernMessage({
      ...zeros,
      processed: 1,
      flagged: 1,
      holdCapBlocked: 1,
      holdsExpired: 2,
    });
    expect(msg).toMatch(/hold queue is full/);
    expect(msg).toMatch(/2 hold\(s\) expired unresolved and were closed without promotion/);
    expect(msg).not.toContain(' held');
  });

  it('an expiry alone is not idle', () => {
    expect(isIdle({ ...zeros, holdsExpired: 1 })).toBe(false);
    expect(isIdle({ ...zeros, held: 1 })).toBe(false);
    expect(isIdle({ ...zeros, held: 0, holdsExpired: 0, holdCapBlocked: 0 })).toBe(true);
    expect(formatGovernMessage({ ...zeros, holdsExpired: 1 })).toMatch(/^Governed 0 inbox/);
  });
});
