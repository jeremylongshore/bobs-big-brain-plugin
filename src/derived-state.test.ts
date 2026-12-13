import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ExportStateRepository,
  IndexStateRepository,
  MemoryRepository,
} from '@qmd-team-intent-kb/store';
import type { BrainConfig } from './config.js';

// The chain's two external effects are stubbed so the test pins only the
// recording contract: markIndexed runs with the PRE-chain watermark, and only
// when the export reconcile and the qmd update both succeeded.
const runExport = vi.fn();
const update = vi.fn();
const ensureCollections = vi.fn();
const denseSync = vi.fn();

vi.mock('@qmd-team-intent-kb/git-exporter', () => ({
  runExport: (...args: unknown[]) => runExport(...args),
}));
vi.mock('./qmd-command.js', () => ({
  createLocalQmdBinding: async () => ({
    adapter: { ensureCollections, update, denseSync },
    provenance: () => null,
  }),
  legacyQmdBinary: () => undefined,
}));

const { refreshDerivedState } = await import('./derived-state.js');

const config = { tenantId: 'tenant-a', exportDir: '/unused' } as unknown as BrainConfig;
const okExport = { written: [], archived: [], removed: [], unchanged: 0, quarantined: [] };

function deps(clock: string[]) {
  const markIndexed = vi.fn();
  const now = vi.fn(() => {
    const next = clock.shift();
    if (next === undefined) throw new Error('clock exhausted');
    return next;
  });
  return {
    markIndexed,
    args: {
      memoryRepo: {} as MemoryRepository,
      exportStateRepo: {} as ExportStateRepository,
      indexStateRepo: { markIndexed } as unknown as IndexStateRepository,
      now,
    },
  };
}

describe('refreshDerivedState records index completion', () => {
  beforeEach(() => {
    runExport.mockReset().mockResolvedValue(okExport);
    ensureCollections.mockReset().mockResolvedValue({ ok: true });
    update.mockReset().mockResolvedValue({ ok: true });
    denseSync.mockReset().mockResolvedValue(null);
  });

  it('marks the tenant indexed at the pre-chain watermark when export and update succeed', async () => {
    const d = deps(['2026-12-02T01:00:00.000Z', '2026-12-02T01:00:09.000Z']);
    const out = await refreshDerivedState(config, d.args);
    expect(out.indexUpdated).toBe(true);
    expect(out.indexRecorded).toBe(true);
    expect(d.markIndexed).toHaveBeenCalledTimes(1);
    expect(d.markIndexed).toHaveBeenCalledWith('tenant-a', '2026-12-02T01:00:00.000Z');
  });

  it('does not mark when the export reconcile fails', async () => {
    runExport.mockRejectedValue(new Error('disk full'));
    const d = deps(['2026-12-02T01:00:00.000Z', '2026-12-02T01:00:09.000Z']);
    const out = await refreshDerivedState(config, d.args);
    expect(out.exportError).toBe('disk full');
    expect(out.indexRecorded).toBe(false);
    expect(d.markIndexed).not.toHaveBeenCalled();
  });

  it('does not mark when the qmd update fails', async () => {
    update.mockResolvedValue({ ok: false, error: { code: 'exec_failed', message: 'locked' } });
    const d = deps(['2026-12-02T01:00:00.000Z', '2026-12-02T01:00:09.000Z']);
    const out = await refreshDerivedState(config, d.args);
    expect(out.indexUpdated).toBe(false);
    expect(out.indexRecorded).toBe(false);
    expect(d.markIndexed).not.toHaveBeenCalled();
  });

  it('leaves the summary unchanged when no index-state repository is given', async () => {
    const d = deps(['2026-12-02T01:00:00.000Z', '2026-12-02T01:00:09.000Z']);
    const out = await refreshDerivedState(config, {
      memoryRepo: d.args.memoryRepo,
      exportStateRepo: d.args.exportStateRepo,
      now: d.args.now,
    });
    expect(out.indexUpdated).toBe(true);
    expect(out).not.toHaveProperty('indexRecorded');
  });
});

describe('refreshDerivedState keeps the embedding index current', () => {
  const report = { embedded: 3, removed: 1, skipped: 0, totalDocs: 40, serviceDown: false };

  beforeEach(() => {
    runExport.mockReset().mockResolvedValue(okExport);
    ensureCollections.mockReset().mockResolvedValue({ ok: true });
    update.mockReset().mockResolvedValue({ ok: true });
    denseSync.mockReset().mockResolvedValue(report);
  });

  it('syncs dense after the keyword update and reports it', async () => {
    const d = deps(['2026-12-13T01:00:00.000Z', '2026-12-13T01:00:09.000Z']);
    const out = await refreshDerivedState(config, d.args);
    expect(denseSync).toHaveBeenCalledTimes(1);
    expect(update.mock.invocationCallOrder[0]).toBeLessThan(
      denseSync.mock.invocationCallOrder[0]!,
    );
    expect(out.dense).toEqual(report);
    expect(out.indexUpdated).toBe(true);
  });

  it('still records the keyword index when the embedder is down', async () => {
    const down = { embedded: 0, removed: 0, skipped: 0, totalDocs: 0, serviceDown: true };
    denseSync.mockResolvedValue(down);
    const d = deps(['2026-12-13T01:00:00.000Z', '2026-12-13T01:00:09.000Z']);
    const out = await refreshDerivedState(config, d.args);
    expect(out.dense).toEqual(down);
    expect(out.indexUpdated).toBe(true);
    expect(out.indexRecorded).toBe(true);
  });

  it('omits dense when it is turned off', async () => {
    denseSync.mockResolvedValue(null);
    const d = deps(['2026-12-13T01:00:00.000Z', '2026-12-13T01:00:09.000Z']);
    const out = await refreshDerivedState(config, d.args);
    expect(out).not.toHaveProperty('dense');
  });

  it('does not sync dense when the keyword update fails', async () => {
    update.mockResolvedValue({ ok: false, error: { code: 'exec_failed', message: 'locked' } });
    const d = deps(['2026-12-13T01:00:00.000Z', '2026-12-13T01:00:09.000Z']);
    const out = await refreshDerivedState(config, d.args);
    expect(denseSync).not.toHaveBeenCalled();
    expect(out).not.toHaveProperty('dense');
  });
});
