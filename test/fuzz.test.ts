/**
 * Property-based fuzz suite for RunForge VS Code pure parsers, validators,
 * formatters, and markdown renderers.
 */

import { describe, it, expect, vi } from 'vitest';
import fc from "fast-check";

vi.mock('vscode', () => ({
  window: {
    createOutputChannel: () => ({
      appendLine: () => {},
      show: () => {},
      dispose: () => {},
      clear: () => {},
    }),
    showWarningMessage: () => Promise.resolve(undefined),
    showErrorMessage: () => Promise.resolve(undefined),
    showInformationMessage: () => Promise.resolve(undefined),
    showTextDocument: () => Promise.resolve(undefined),
  },
  workspace: {
    workspaceFolders: undefined,
    openTextDocument: () => Promise.resolve({}),
    getConfiguration: () => ({ get: () => undefined }),
  },
  commands: {
    executeCommand: () => Promise.resolve(undefined),
  },
  ViewColumn: { Active: 1, Beside: 2 },
  Uri: { file: (p: string) => ({ fsPath: p }) },
}));

import {
  EventStreamConsumer,
  EVENT_TYPES,
  parseEventLine,
} from '../src/observability/event-stream-consumer.js';
import { isValidCancelledMarker } from '../src/observability/cancelled-marker-reader.js';
import { escapeTableCell } from '../src/observability/render/escape.js';
import { renderRecoveryReport } from '../src/observability/render/recovery-report-summary.js';
import { renderRunSummary } from '../src/observability/render/run-summary.js';
import { renderArtifactSummary } from '../src/observability/render/artifact-summary.js';
import { formatFeatureImportance } from '../src/observability/feature-importance-command.js';
import { formatLinearCoefficients } from '../src/observability/linear-coefficients-command.js';
import { formatMetricsV1 } from '../src/observability/metrics-v1-command.js';
import { formatBytes, selectDevice, type GpuInfo } from '../src/runner/gpu-probe.js';
import { formatDuration } from '../src/utils/format.js';
import { isValidRunId, parseRunId, toSlug } from '../src/workspace/run-folder.js';

describe('property-based fuzz suite', () => {
  it('parseEventLine never throws on arbitrary text or JSON payloads', () => {
    fc.assert(
      fc.property(fc.string(), (line) => {
        const res = parseEventLine(line);
        expect(['event', 'log', 'skipped']).toContain(res.kind);
      }),
      { numRuns: 300 }
    );

    fc.assert(
      fc.property(fc.jsonValue(), (payload) => {
        const res = parseEventLine(JSON.stringify(payload));
        expect(['event', 'log', 'skipped']).toContain(res.kind);
      }),
      { numRuns: 300 }
    );
  });

  it('parseEventLine validates structured event shapes and EventStreamConsumer isolates subscriber faults', () => {
    const validEventTypes = Object.values(EVENT_TYPES);
    fc.assert(
      fc.property(
        fc.record({
          event: fc.oneof(fc.constantFrom(...validEventTypes), fc.string()),
          timestamp: fc.oneof(fc.string(), fc.integer()),
          run_id: fc.oneof(fc.string(), fc.constant(undefined)),
          preset_id: fc.oneof(fc.constantFrom('std-train', 'hq-train'), fc.string()),
          model_family: fc.oneof(
            fc.constantFrom('logistic_regression', 'random_forest', 'linear_svc'),
            fc.string()
          ),
          epoch: fc.integer({ min: -5, max: 100 }),
          total_epochs: fc.integer({ min: -5, max: 100 }),
          seconds_remaining: fc.integer({ min: -10, max: 120 }),
          artifact_count: fc.integer({ min: -5, max: 20 }),
          step: fc.string(),
        }),
        (obj) => {
          const consumer = new EventStreamConsumer();
          consumer.subscribe(() => {
            throw new Error('faulty subscriber');
          });
          const res = consumer.push(JSON.stringify(obj));
          expect(['event', 'log', 'skipped']).toContain(res.kind);
          if (res.kind === 'event') {
            expect(consumer.wasObserved(res.event.event)).toBe(true);
            expect(consumer.snapshot().length).toBe(1);
          } else if (res.kind === 'skipped') {
            expect(consumer.skippedSnapshot().length).toBe(1);
          }
        }
      ),
      { numRuns: 250 }
    );
  });

  it('isValidCancelledMarker safely rejects arbitrary values without throwing', () => {
    fc.assert(
      fc.property(fc.anything(), (val) => {
        const ok = isValidCancelledMarker(val);
        expect(typeof ok).toBe('boolean');
        if (ok) {
          const rec = val as Record<string, unknown>;
          expect(rec.schema_version).toBe('cancelled.v1.0.0');
          expect(typeof rec.run_id).toBe('string');
          expect((rec.run_id as string).length).toBeGreaterThan(0);
        }
      }),
      { numRuns: 300 }
    );
  });

  it('toSlug and parseRunId enforce canonical slug and run ID invariants', () => {
    fc.assert(
      fc.property(fc.string(), (raw) => {
        const slug = toSlug(raw);
        expect(slug.length).toBeGreaterThanOrEqual(1);
        expect(slug.length).toBeLessThanOrEqual(32);
        expect(slug).toMatch(/^[a-z0-9-]+$/);
        expect(slug.startsWith('-')).toBe(false);
        expect(slug.endsWith('-')).toBe(false);

        const candidateId = `20261208-120000-${slug}-a1b2`;
        expect(isValidRunId(candidateId)).toBe(true);
        const parsed = parseRunId(candidateId);
        expect(parsed).toEqual({
          date: '20261208',
          time: '120000',
          slug,
          rand: 'a1b2',
        });
      }),
      { numRuns: 300 }
    );
  });

  it('formatBytes and formatDuration never emit NaN or undefined across extreme numbers', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.double({ noDefaultInfinity: false, noNaN: false }),
          fc.integer({ min: -1_000_000, max: 1e16 })
        ),
        (n) => {
          const b = formatBytes(n);
          const d = formatDuration(n);
          expect(b).not.toContain('NaN');
          expect(b).not.toContain('undefined');
          expect(b).not.toContain('Infinity');
          expect(d).not.toContain('NaN');
          expect(d).not.toContain('undefined');
          expect(d).not.toContain('Infinity');
        }
      ),
      { numRuns: 300 }
    );
  });

  it('selectDevice always picks cpu or cuda consistently', () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.integer({ min: 0, max: 64 * 1024 * 1024 * 1024 }),
        fc.integer({ min: 0, max: 64 * 1024 * 1024 * 1024 }),
        fc.constantFrom<'torch' | 'nvidia-smi' | 'none'>('torch', 'nvidia-smi', 'none'),
        fc.constantFrom<'std-train' | 'hq-train'>('std-train', 'hq-train'),
        (cudaAvailable, totalVram, freeVram, detectionMethod, presetId) => {
          const info: GpuInfo = {
            cuda_available: cudaAvailable,
            total_vram: totalVram,
            free_vram: freeVram,
            detection_method: detectionMethod,
            status: 'fuzz',
          };
          const sel = selectDevice(info, presetId);
          expect(['cpu', 'cuda']).toContain(sel.device);
          if (!cudaAvailable) {
            expect(sel.device).toBe('cpu');
          }
        }
      ),
      { numRuns: 200 }
    );
  });

  it('escapeTableCell neutralizes pipes and line breaks across arbitrary strings', () => {
    fc.assert(
      fc.property(fc.string(), (s) => {
        const escaped = escapeTableCell(s);
        expect(escaped).not.toMatch(/[\r\n]/);
        // Every pipe must be preceded by an odd number of backslashes
        for (let i = 0; i < escaped.length; i++) {
          if (escaped[i] === '|') {
            let slashes = 0;
            for (let j = i - 1; j >= 0 && escaped[j] === '\\'; j--) {
              slashes++;
            }
            expect(slashes % 2).toBe(1);
          }
        }
      }),
      { numRuns: 300 }
    );
  });

  it('formatters and markdown renderers never throw on adversarial artifact shapes', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            name: fc.string(),
            importance: fc.double({ min: -10, max: 100, noDefaultInfinity: false, noNaN: false }),
            rank: fc.integer({ min: 1, max: 100 }),
            index: fc.integer({ min: 0, max: 100 }),
          }),
          { minLength: 0, maxLength: 15 }
        ),
        fc.array(
          fc.record({
            name: fc.string(),
            coefficient: fc.double({ min: -100, max: 100, noDefaultInfinity: false, noNaN: false }),
            abs_coefficient: fc.double({ min: -10, max: 100, noDefaultInfinity: false, noNaN: false }),
            rank: fc.integer({ min: 1, max: 100 }),
          }),
          { minLength: 0, maxLength: 15 }
        ),
        fc.array(fc.string(), { minLength: 0, maxLength: 6 }),
        fc.array(fc.double({ min: 0, max: 1, noNaN: true }), { minLength: 0, maxLength: 4 }),
        (fiItems, lcItems, labels, scores) => {
          const fiOut = formatFeatureImportance({
            schema_version: '0.3.4',
            model_family: 'random_forest',
            importance_type: 'gini',
            num_features: fiItems.length,
            features_by_importance: fiItems,
            features_by_original_order: fiItems,
            top_k: fiItems.slice(0, 3).map((x) => x.name),
          });
          expect(typeof fiOut).toBe('string');

          const lcOut = formatLinearCoefficients({
            schema_version: '0.3.5',
            model_family: 'logistic_regression',
            coefficient_space: 'standardized',
            num_features: lcItems.length,
            num_classes: 2,
            classes: [0, 1],
            intercepts: [{ class: 1, intercept: 0 }],
            coefficients_by_class: [{ class: 1, features: lcItems }],
            top_k_by_class: [{ class: 1, top_features: [] }],
          });
          expect(typeof lcOut).toBe('string');

          const mOut = formatMetricsV1({
            schema_version: '0.3.3',
            metrics_profile: 'classification.base.v1',
            num_classes: labels.length,
            accuracy: 0.5,
            precision_macro: 0.5,
            recall_macro: 0.5,
            f1_macro: 0.5,
            class_labels: labels,
            per_class_precision: scores,
            per_class_recall: scores,
            per_class_f1: scores,
          });
          expect(typeof mOut).toBe('string');
        }
      ),
      { numRuns: 150 }
    );

    fc.assert(
      fc.property(
        fc.string(),
        fc.string(),
        fc.string(),
        (runId, labelCol, msg) => {
          const summary = renderRunSummary(
            {
              run_id: runId,
              runforge_version: '1.2.3',
              schema_version: 'run.v0.3.6',
              created_at: '2026-12-08T00:00:00Z',
              label_column: labelCol,
              model_family: 'logistic_regression',
              num_samples: 10,
              num_features: 2,
              dropped_rows_missing_values: 0,
              dataset: { path: 'data.csv', fingerprint_sha256: '0'.repeat(64) },
              metrics: { accuracy: 0.5, num_samples: 10, num_features: 2 },
              metrics_v1: {
                schema_version: 'metrics.v1',
                metrics_profile: 'classification.base.v1',
                artifact_path: 'metrics.v1.json',
              },
              artifacts: { model_pkl: 'model.pkl' },
            },
            runId,
            { deterministic: true }
          );
          expect(summary).toContain('# Run Summary');

          const report = renderRecoveryReport({
            recovered_at: '2026-12-08T00:00:00Z',
            scanned_run_dirs: 1,
            already_indexed: 0,
            recovered: [{ run_id: runId, run_dir: `.ml/runs/${runId}`, reason: 'missing_from_index' }],
            skipped: [{ run_dir: `.ml/runs/${runId}`, error: 'CORRUPT_JSON', message: msg }],
            cancelled_excluded: [],
          });
          expect(report).toContain('# Recovery Report');

          const artifact = renderArtifactSummary({
            schema_version: '0.2.2.2',
            artifact_path: 'model.pkl',
            pipeline_steps: [{ name: labelCol, type: 'StandardScaler', module: 'sklearn.preprocessing' }],
            has_preprocessing: true,
            step_count: 1,
          });
          expect(artifact).toContain('# Pipeline Inspection');
        }
      ),
      { numRuns: 150 }
    );
  });
});
