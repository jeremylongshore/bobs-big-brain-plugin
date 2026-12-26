/**
 * Which rules turned a candidate away, and how much is waiting for a person.
 * Pure functions with no DB or registrar imports, so they run in the
 * dependency-free unit lane.
 */

/** One rejected or flagged candidate and the rules that decided it. Never carries content. */
export interface RuleDecision {
  candidateId: string;
  outcome: 'rejected' | 'flagged';
  /** Rule types (e.g. `secret_detection`); a rule id when its type was not recorded. */
  rules: string[];
}

/** The parts of the policy engine's result this module reads. */
interface PipelineEvidence {
  evaluations: ReadonlyArray<{ ruleId: string; ruleType: string }>;
  rejectedBy?: string;
  flaggedBy?: string[];
}

/**
 * Name the rules behind a decision. A rule's free-text `reason` is left out on
 * purpose: it can quote the capture, and a secret match must not be echoed back.
 */
export function decidingRules(
  outcome: RuleDecision['outcome'],
  evidence: PipelineEvidence | undefined,
): string[] {
  if (evidence === undefined) return [];
  const ids =
    outcome === 'rejected' && evidence.rejectedBy !== undefined
      ? [evidence.rejectedBy]
      : (evidence.flaggedBy ?? []);
  const names = ids.map((id) => evidence.evaluations.find((e) => e.ruleId === id)?.ruleType ?? id);
  return [...new Set(names)];
}

/** e.g. " Rejected by secret_detection (1). Flagged by relevance_score (2), trust_level (1)." */
export function ruleSentence(decisions: readonly RuleDecision[] | undefined): string {
  const part = (outcome: RuleDecision['outcome'], label: string): string => {
    const counts = new Map<string, number>();
    for (const d of decisions ?? []) {
      if (d.outcome !== outcome) continue;
      for (const rule of d.rules) counts.set(rule, (counts.get(rule) ?? 0) + 1);
    }
    if (counts.size === 0) return '';
    const list = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    return ` ${label} by ${list.map(([rule, n]) => `${rule} (${n})`).join(', ')}.`;
  };
  return part('rejected', 'Rejected') + part('flagged', 'Flagged');
}

export interface ReviewBacklog {
  /** Ingested but not settled: new since the last govern pass, or flagged for a person. */
  inbox: number;
  /** Member proposals and holds waiting for a person. */
  quarantined: number;
  oldestCapturedAt?: string;
  /** Whole days since the oldest waiting capture. */
  oldestDays?: number;
}

export function summarizeBacklog(
  inbox: ReadonlyArray<{ capturedAt: string }>,
  quarantined: ReadonlyArray<{ capturedAt: string }>,
  now: Date,
): ReviewBacklog {
  let oldest: string | undefined;
  for (const { capturedAt } of [...inbox, ...quarantined]) {
    // Compare instants: ISO timestamps with different offsets do not sort as text.
    if (oldest === undefined || Date.parse(capturedAt) < Date.parse(oldest)) oldest = capturedAt;
  }
  return {
    inbox: inbox.length,
    quarantined: quarantined.length,
    ...(oldest !== undefined
      ? {
          oldestCapturedAt: oldest,
          oldestDays: Math.max(0, Math.floor((now.getTime() - Date.parse(oldest)) / 86_400_000)),
        }
      : {}),
  };
}
