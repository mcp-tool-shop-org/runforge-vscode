/**
 * Regression tests for Wave G38 performance fixes:
 * - P2 [a52a5f87]: async `getLatestRunDirAsync` and bounded concurrency helper
 * - P2 [3b2a07cb]: parallel orphan/cancelled scans and fast-path index recovery
 *   skipping JSON re-parsing for already-indexed run directories
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';

vi.mock('vscode', () => ({
  window: {
    showInformationMessage: () => Promise.resolve(undefined),
    showErrorMessage: () => Promise.resolve(undefined),
    showTextDocument: () => Promise.resolve(undefined),
  },
  workspace: {
    workspaceFolders: undefined,
    openTextDocument: () => Promise.resolve(undefined),
  },
}));

import { getLatestRunDirAsync, mapWithConcurrency } from '../src/observability/fs-safe.js';
import { listOrphanedRuns } from '../src/observability/orphan-markers.js';
import { listCancelledRuns } from '../src/observability/cancelled-marker-reader.js';
import { recoverIndexForWorkspace } from '../src/observability/recover-index-command.js';

describe('Wave G38 async & parallel observability regressions', () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'runforge-g38-'));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('mapWithConcurrency bounds in-flight work and preserves order', async () => {
    let active = 0;
    let peak = 0;
    const input = Array.from({ length: 20 }, (_, i) => i);
    const out = await mapWithConcurrency(input, 4, async (v) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, (20 - v) % 5));
      active -= 1;
      return v * 10;
    });
    expect(out).toEqual(input.map((v) => v * 10));
    expect(peak).toBeLessThanOrEqual(4);
    expect(await mapWithConcurrency([], 4, async (v) => v)).toEqual([]);
  });

  it('getLatestRunDirAsync returns null when missing/empty and picks newest mtime', async () => {
    expect(await getLatestRunDirAsync(root)).toBeNull();
    const runs = path.join(root, '.ml', 'runs');
    await fs.mkdir(runs, { recursive: true });
    expect(await getLatestRunDirAsync(root)).toBeNull();

    const older = path.join(runs, 'run-older');
    const newer = path.join(runs, 'run-newer');
    await fs.mkdir(older);
    await fs.mkdir(newer);
    const tOld = new Date('2026-01-01T00:00:00Z');
    const tNew = new Date('2026-06-01T00:00:00Z');
    await fs.utimes(older, tOld, tOld);
    await fs.utimes(newer, tNew, tNew);

    expect(await getLatestRunDirAsync(root)).toBe(newer);
  });

  it('listOrphanedRuns and listCancelledRuns scan many directories concurrently', async () => {
    const runs = path.join(root, '.ml', 'runs');
    await fs.mkdir(runs, { recursive: true });
    for (let i = 0; i < 24; i++) {
      const id = `run-${String(i).padStart(2, '0')}`;
      const dir = path.join(runs, id);
      await fs.mkdir(dir);
      if (i % 6 === 0) {
        await fs.writeFile(path.join(dir, 'run.json'), JSON.stringify({ run_id: id }));
        await fs.writeFile(
          path.join(dir, '.index-orphan'),
          JSON.stringify({
            schema_version: 'index-orphan.v1.0.0',
            run_id: id,
            run_dir: `.ml/runs/${id}`,
            written_at: '2026-04-25T12:00:00Z',
            error: { type: 'OSError', message: 'disk full' },
            index_path: '.ml/outputs/index.json',
          })
        );
      } else if (i % 6 === 3) {
        await fs.writeFile(
          path.join(dir, '.cancelled'),
          JSON.stringify({
            schema_version: 'cancelled.v1.0.0',
            run_id: id,
            run_dir: `.ml/runs/${id}`,
            cancelled_at: '2026-04-25T12:00:00Z',
            step: 'training',
          })
        );
      }
    }

    const [orphans, cancelled] = await Promise.all([
      listOrphanedRuns(root),
      listCancelledRuns(root),
    ]);
    expect(orphans.orphans.map((o) => o.run_id).sort()).toEqual([
      'run-00',
      'run-06',
      'run-12',
      'run-18',
    ]);
    expect(cancelled.cancelled.map((c) => c.run_id).sort()).toEqual([
      'run-03',
      'run-09',
      'run-15',
      'run-21',
    ]);
  });

  it('recoverIndexForWorkspace skips re-parsing run.json for already-indexed run dirs', async () => {
    const runs = path.join(root, '.ml', 'runs');
    const outputs = path.join(root, '.ml', 'outputs');
    await fs.mkdir(outputs, { recursive: true });
    await fs.mkdir(path.join(runs, 'run-indexed'), { recursive: true });
    // Even if we write minimal placeholder content, the fast path checks presence
    // of run.json + run_dir membership without JSON-parsing already-indexed dirs.
    await fs.writeFile(path.join(runs, 'run-indexed', 'run.json'), '{not-reparsed');
    await fs.mkdir(path.join(runs, 'run-new'), { recursive: true });
    await fs.writeFile(
      path.join(runs, 'run-new', 'run.json'),
      JSON.stringify({
        run_id: 'run-new',
        runforge_version: '1.0.1',
        schema_version: 'run.v0.3.6',
        created_at: '2026-10-01T08:00:00Z',
        dataset: { path: 'data.csv', fingerprint_sha256: 'a'.repeat(64) },
        label_column: 'y',
        model_family: 'logistic_regression',
        num_samples: 10,
        num_features: 2,
        dropped_rows_missing_values: 0,
        metrics: { accuracy: 0.9, num_samples: 10, num_features: 2 },
        artifacts: { model_pkl: 'model.pkl' },
      })
    );
    await fs.writeFile(
      path.join(outputs, 'index.json'),
      JSON.stringify({
        schema_version: '0.2.2.1',
        runs: [{ run_id: 'run-indexed', run_dir: '.ml/runs/run-indexed' }],
      })
    );

    const report = await recoverIndexForWorkspace(root);
    expect(report.already_indexed).toBe(1);
    expect(report.recovered.map((r) => r.run_id)).toEqual(['run-new']);
    expect(report.skipped).toEqual([]);
  });
});
