import { runExport } from '@qmd-team-intent-kb/git-exporter';
import type {
  MemoryRepository,
  ExportStateRepository,
  IndexStateRepository,
} from '@qmd-team-intent-kb/store';
import type {
  DenseIndexReport,
  ResolvedQmdBinary,
  QmdCommandProvenance,
  QmdError,
} from '@qmd-team-intent-kb/qmd-adapter';
import { createLocalQmdBinding, legacyQmdBinary } from './qmd-command.js';
import type { BrainConfig } from './config.js';

/** Real counts from one export reconcile pass. */
export interface ExportSummary {
  written: number;
  archived: number;
  removed: number;
  /** Files already correct and left untouched. */
  unchanged: number;
  /** Memories set aside (unmappable category / write failure), never silently dropped. */
  quarantined: number;
  /** Orphan removals refused by the mass-delete guard (empty/wrong DB protection). */
  removalBlocked?: { orphans: number; limit: number };
}

/** Compose a qmd failure into one line: the message, plus the stderr tail if any. */
function describeQmdError(error: QmdError): string {
  const tail = error.stderr?.trim().split('\n').slice(-3).join(' | ');
  return tail !== undefined && tail !== '' && error.code !== 'not_available'
    ? `${error.message}: ${tail}`
    : error.message;
}

export interface DerivedSummary {
  exported: number;
  export?: ExportSummary;
  exportError?: string;
  indexUpdated: boolean;
  indexError?: string;
  /**
   * True when this pass recorded index completion (`markIndexed`) for the
   * tenant, clearing the derived staleness gauge up to the pre-chain watermark.
   */
  indexRecorded?: boolean;
  /**
   * The embedding (dense) index sync that follows a successful keyword update.
   * Absent when dense is off or the keyword update failed. `serviceDown: true`
   * means the embedder was unreachable and the dense index stays behind; it
   * never fails the pass.
   */
  dense?: DenseIndexReport;
  qmdBinary?: ResolvedQmdBinary;
  qmdCommand?: QmdCommandProvenance;
}

/** Reconcile derived files/indexes only; never ingest or govern pending candidates.
 * Call under the existing brain write lock. Errors are reported independently of
 * any preceding committed disposition; this function does not roll it back.
 */
export async function refreshDerivedState(
  config: BrainConfig,
  deps: {
    memoryRepo: MemoryRepository;
    exportStateRepo: ExportStateRepository;
    /** When given, a fully successful export + reindex records index completion. */
    indexStateRepo?: IndexStateRepository;
    now?: () => string;
  },
): Promise<DerivedSummary> {
  const { memoryRepo, exportStateRepo, indexStateRepo } = deps;
  const now = deps.now ?? ((): string => new Date().toISOString());
  // Watermark BEFORE the chain runs, as the Registrar API index refresher does:
  // marking with the pre-chain instant can only under-claim freshness. Without
  // this record the tenant's staleness gauge (index_state.last_indexed_at vs
  // curated_memories.promoted_at) grows forever in local mode, and the nightly
  // compile's reindex gate can never pass.
  const indexedAt = now();
  // 3. RECONCILE the markdown tree with the DB (file generation only). Not an
  //    incremental "export what was just promoted": lifecycle changes made
  //    outside a promotion (curator batch-transition, brain_transition) never
  //    produce a promotion, so an incremental pass reported `exported: 0` and
  //    left archived/superseded memories sitting in their active directories.
  //    Reconcile converges the whole tree on the DB (write, archive-move, remove
  //    stale) and is content-compared, so it is idempotent and crash-repairing.
  let exported = 0;
  let exportSummary: ExportSummary | undefined;
  let exportError: string | undefined;
  try {
    const ex = await runExport(
      memoryRepo,
      exportStateRepo,
      {
        outputDir: config.exportDir,
        targetId: 'kb-export-default',
        tenantId: config.tenantId,
        reconcile: true,
      },
      () => new Date().toISOString(),
    );
    exportSummary = {
      written: ex.written.length,
      archived: ex.archived.length,
      removed: ex.removed.length,
      unchanged: ex.unchanged,
      quarantined: ex.quarantined.length,
      ...(ex.removalBlocked !== undefined ? { removalBlocked: ex.removalBlocked } : {}),
    };
    exported = exportSummary.written + exportSummary.archived + exportSummary.removed;
  } catch (e) {
    exportError = e instanceof Error ? e.message : String(e);
    process.stderr.write(`[govern] export failed: ${exportError}\n`);
  }

  // 4. Refresh through the shared command route. A declared owned artifact
  // stays selected; no legacy pre-resolution can pin over its Node prefix.
  // Governance/export/audit still complete when the refresh fails.
  let indexUpdated = false;
  let indexError: string | undefined;
  let dense: DenseIndexReport | undefined;
  let qmdCommand: QmdCommandProvenance | undefined;
  let qmdBinary: ResolvedQmdBinary | undefined;
  try {
    const binding = await createLocalQmdBinding(config);
    try {
      const ensure = await binding.adapter.ensureCollections();
      if (!ensure.ok) throw new Error(describeQmdError(ensure.error));
      const upd = await binding.adapter.update();
      if (!upd.ok) throw new Error(describeQmdError(upd.error));
      indexUpdated = true;
      // Bring the embedding index along, as the registrar's reindex() does.
      // Without it the keyword index is marked current, the heal's staleness
      // gate never runs a full reindex, and the dense index silently freezes
      // (it did, from 2026-10-23 to 2026-12-13). Never throws; an embedder
      // outage comes back as serviceDown.
      dense = (await binding.adapter.denseSync()) ?? undefined;
    } finally {
      qmdCommand = binding.provenance() ?? undefined;
      qmdBinary = legacyQmdBinary(qmdCommand ?? null);
    }
  } catch (e) {
    indexError = e instanceof Error ? e.message : String(e);
  }

  // Record completion only when BOTH halves of the chain succeeded: a failed
  // export leaves the markdown tree (and so the index) behind the DB.
  let indexRecorded: boolean | undefined;
  if (indexStateRepo !== undefined) {
    indexRecorded = false;
    if (indexUpdated && exportError === undefined) {
      try {
        indexStateRepo.markIndexed(config.tenantId, indexedAt);
        indexRecorded = true;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        process.stderr.write(`[govern] recording index completion failed: ${msg}\n`);
      }
    }
  }

  return {
    exported,
    ...(exportSummary !== undefined ? { export: exportSummary } : {}),
    ...(exportError !== undefined ? { exportError } : {}),
    indexUpdated,
    indexError,
    ...(indexRecorded !== undefined ? { indexRecorded } : {}),
    ...(dense !== undefined ? { dense } : {}),
    ...(qmdBinary !== undefined ? { qmdBinary } : {}),
    ...(qmdCommand !== undefined ? { qmdCommand } : {}),
  };
}
