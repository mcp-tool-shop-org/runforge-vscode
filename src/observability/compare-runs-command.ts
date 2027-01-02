/**
 * Run Comparison Command (`v1.3.0` — `runforge.compareRuns`)
 *
 * Side-by-side forensic diff between two RunForge runs (`baseline` vs `candidate`).
 *
 * Follows `docs/CONTRACTS.md`:
 * - Rule 1, Rule 2, Rule 3 & Pattern #11: consumes canonical `RunMetadata`, `MetricsV1`,
 *   `RunComparisonDiff`, `RunMetricDelta`, `ARTIFACT_FILENAMES` from `../types.js` — zero shadow types.
 * - Pattern #16: exports `compareTwoRuns()` and `renderRunComparisonMarkdown()` as pure/library
 *   functions exercised directly by tests without UI mocks.
 * - Pattern #17: uses `path.join` for filesystem I/O and `path.posix` / forward slashes for all
 *   user-rendered Markdown paths, redacting any absolute host path outside the workspace to its basename.
 */

import * as vscode from 'vscode';
import * as path from 'node:path';
import {
  ARTIFACT_FILENAMES,
  type IndexEntry,
  type MetricsV1,
  type RunComparisonDiff,
  type RunMetadata,
  type RunMetricDelta,
} from '../types.js';
import { getRecentRuns } from '../workspace/index-manager.js';
import {
  exists,
  getActionableMessage,
  readJsonFile,
  resolveContainedPath,
  safeReadRunJson,
  type SafeResult,
} from './fs-safe.js';

/**
 * Normalize a dataset path stored in `run.json` into a privacy-safe, POSIX-formatted display string:
 * - If inside `workspaceRoot`, returns the workspace-relative POSIX path (`e.g. "data/iris.csv"`).
 * - Otherwise returns `path.basename(...)` so local home/user directory paths never leak into Markdown reports.
 */
export function sanitizeDatasetDisplayPath(workspaceRoot: string, rawDatasetPath: string): string {
  if (!rawDatasetPath) {
    return '(unknown)';
  }
  const hasWinDriveOrUnc = /^[A-Za-z]:[\\/]/.test(rawDatasetPath) || rawDatasetPath.startsWith('\\\\');
  const wsHasWinDrive = /^[A-Za-z]:[\\/]/.test(workspaceRoot) || workspaceRoot.startsWith('\\\\');
  const isCrossOsAbsolute =
    (hasWinDriveOrUnc && !wsHasWinDrive) ||
    (rawDatasetPath.startsWith('/') && wsHasWinDrive);

  if (!isCrossOsAbsolute) {
    const contained = resolveContainedPath(workspaceRoot, rawDatasetPath);
    if (contained) {
      const rel = path.relative(path.resolve(workspaceRoot), contained);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        return rel.split(path.sep).join(path.posix.sep);
      }
    }
  }
  const normalized = rawDatasetPath.replace(/\\/g, '/');
  return path.posix.basename(normalized) || '(unknown)';
}

/**
 * Normalize a run directory reference to POSIX separators for display.
 */
function toPosixRunDir(runDir: string): string {
  return runDir.replace(/\\/g, '/').replace(/^\.\//, '');
}

async function readOptionalMetricsV1(
  workspaceRoot: string,
  runDir: string,
  meta: RunMetadata
): Promise<MetricsV1 | undefined> {
  const containedDir = resolveContainedPath(workspaceRoot, runDir);
  if (!containedDir) {
    return undefined;
  }
  const relArtifact = meta.metrics_v1?.artifact_path || ARTIFACT_FILENAMES.METRICS_V1_JSON;
  const target = resolveContainedPath(containedDir, relArtifact);
  if (!target || !(await exists(target))) {
    return undefined;
  }
  const parsed = await readJsonFile<MetricsV1>(target);
  return parsed.ok ? parsed.value : undefined;
}

function buildMetricDelta(
  metric: string,
  baseline: number | undefined,
  candidate: number | undefined,
  higherIsBetter: boolean = true
): RunMetricDelta | null {
  const hasBase = typeof baseline === 'number' && Number.isFinite(baseline);
  const hasCand = typeof candidate === 'number' && Number.isFinite(candidate);
  if (!hasBase && !hasCand) {
    return null;
  }
  return {
    metric,
    baseline: hasBase ? baseline : undefined,
    candidate: hasCand ? candidate : undefined,
    delta: hasBase && hasCand ? candidate! - baseline! : undefined,
    higher_is_better: higherIsBetter,
  };
}

/**
 * Compute a structured comparison between two workspace-relative run directories.
 */
export async function compareTwoRuns(
  workspaceRoot: string,
  baselineRunDir: string,
  candidateRunDir: string
): Promise<SafeResult<RunComparisonDiff>> {
  const baseRes = await safeReadRunJson(workspaceRoot, baselineRunDir);
  if (!baseRes.ok) {
    return baseRes;
  }
  const candRes = await safeReadRunJson(workspaceRoot, candidateRunDir);
  if (!candRes.ok) {
    return candRes;
  }

  const baseMeta = baseRes.value;
  const candMeta = candRes.value;

  const [baseMetrics, candMetrics] = await Promise.all([
    readOptionalMetricsV1(workspaceRoot, baselineRunDir, baseMeta),
    readOptionalMetricsV1(workspaceRoot, candidateRunDir, candMeta),
  ]);

  const rawDeltas: Array<RunMetricDelta | null> = [
    buildMetricDelta(
      'accuracy',
      baseMetrics?.accuracy ?? baseMeta.metrics.accuracy,
      candMetrics?.accuracy ?? candMeta.metrics.accuracy,
      true
    ),
    buildMetricDelta('precision_macro', baseMetrics?.precision_macro, candMetrics?.precision_macro, true),
    buildMetricDelta('recall_macro', baseMetrics?.recall_macro, candMetrics?.recall_macro, true),
    buildMetricDelta('f1_macro', baseMetrics?.f1_macro, candMetrics?.f1_macro, true),
    buildMetricDelta('roc_auc', baseMetrics?.roc_auc, candMetrics?.roc_auc, true),
    buildMetricDelta('log_loss', baseMetrics?.log_loss, candMetrics?.log_loss, false),
  ];

  const metricDeltas = rawDeltas.filter((d): d is RunMetricDelta => d !== null);

  const baseParams = new Map<string, unknown>();
  for (const hp of baseMeta.hyperparameters ?? []) {
    baseParams.set(hp.name, hp.value);
  }
  const candParams = new Map<string, unknown>();
  for (const hp of candMeta.hyperparameters ?? []) {
    candParams.set(hp.name, hp.value);
  }

  const allParamNames = [...new Set([...baseParams.keys(), ...candParams.keys()])].sort();
  const hyperparameterDiffs: RunComparisonDiff['hyperparameter_diffs'] = [];
  for (const name of allParamNames) {
    const bVal = baseParams.get(name);
    const cVal = candParams.get(name);
    if (JSON.stringify(bVal) !== JSON.stringify(cVal)) {
      hyperparameterDiffs.push({
        name,
        baseline_value: bVal,
        candidate_value: cVal,
      });
    }
  }

  const sameProvenance =
    baseMeta.dataset.fingerprint_sha256 === candMeta.dataset.fingerprint_sha256 &&
    baseMeta.label_column === candMeta.label_column;

  return {
    ok: true,
    value: {
      baseline: {
        run_id: baseMeta.run_id,
        run_dir: toPosixRunDir(baselineRunDir),
        created_at: baseMeta.created_at,
        model_family: baseMeta.model_family,
        profile_name: baseMeta.profile_name,
        dataset_path: sanitizeDatasetDisplayPath(workspaceRoot, baseMeta.dataset.path),
        dataset_fingerprint_sha256: baseMeta.dataset.fingerprint_sha256,
        label_column: baseMeta.label_column,
        num_samples: baseMeta.num_samples,
        num_features: baseMeta.num_features,
        dropped_rows_missing_values: baseMeta.dropped_rows_missing_values,
        metrics_profile: baseMeta.metrics_v1.metrics_profile,
      },
      candidate: {
        run_id: candMeta.run_id,
        run_dir: toPosixRunDir(candidateRunDir),
        created_at: candMeta.created_at,
        model_family: candMeta.model_family,
        profile_name: candMeta.profile_name,
        dataset_path: sanitizeDatasetDisplayPath(workspaceRoot, candMeta.dataset.path),
        dataset_fingerprint_sha256: candMeta.dataset.fingerprint_sha256,
        label_column: candMeta.label_column,
        num_samples: candMeta.num_samples,
        num_features: candMeta.num_features,
        dropped_rows_missing_values: candMeta.dropped_rows_missing_values,
        metrics_profile: candMeta.metrics_v1.metrics_profile,
      },
      same_dataset_provenance: sameProvenance,
      metric_deltas: metricDeltas,
      hyperparameter_diffs: hyperparameterDiffs,
    },
  };
}

function escapeMdCell(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

function formatMetricVal(metric: string, val: number | undefined): string {
  if (val === undefined || !Number.isFinite(val)) {
    return '—';
  }
  if (metric === 'log_loss') {
    return val.toFixed(4);
  }
  return `${(val * 100).toFixed(2)}%`;
}

function formatMetricDeltaCell(d: RunMetricDelta): string {
  if (d.delta === undefined || !Number.isFinite(d.delta)) {
    return '—';
  }
  const eps = 1e-9;
  if (Math.abs(d.delta) < eps) {
    return '0.00 (unchanged)';
  }
  const sign = d.delta > 0 ? '+' : '';
  const formatted =
    d.metric === 'log_loss'
      ? `${sign}${d.delta.toFixed(4)}`
      : `${sign}${(d.delta * 100).toFixed(2)} pp`;
  const improved = d.higher_is_better ? d.delta > 0 : d.delta < 0;
  return `${formatted} (${improved ? 'improved' : 'regressed'})`;
}

/**
 * Render a deterministic Markdown report for `RunComparisonDiff`.
 */
export function renderRunComparisonMarkdown(diff: RunComparisonDiff): string {
  const lines: string[] = [];

  lines.push(`# Run Comparison: ${diff.baseline.run_id} vs ${diff.candidate.run_id}`);
  lines.push('');

  if (diff.same_dataset_provenance) {
    lines.push(
      `> **Provenance check:** Both runs trained on identical dataset bytes (\`${diff.baseline.dataset_fingerprint_sha256.slice(0, 16)}...\`, label \`${escapeMdCell(diff.baseline.label_column)}\`). Metric deltas are directly comparable.`
    );
  } else {
    lines.push(
      `> **Warning — Dataset provenance differs:** Baseline SHA-256 \`${diff.baseline.dataset_fingerprint_sha256.slice(0, 16)}...\` (label \`${escapeMdCell(diff.baseline.label_column)}\`) != Candidate SHA-256 \`${diff.candidate.dataset_fingerprint_sha256.slice(0, 16)}...\` (label \`${escapeMdCell(diff.candidate.label_column)}\`). Treat metric deltas with caution.`
    );
  }
  lines.push('');

  lines.push('## Overview');
  lines.push('');
  lines.push('| Field | Baseline (A) | Candidate (B) |');
  lines.push('| --- | --- | --- |');
  lines.push(`| Run ID | \`${escapeMdCell(diff.baseline.run_id)}\` | \`${escapeMdCell(diff.candidate.run_id)}\` |`);
  lines.push(`| Created At | ${escapeMdCell(diff.baseline.created_at)} | ${escapeMdCell(diff.candidate.created_at)} |`);
  lines.push(`| Model Family | \`${diff.baseline.model_family}\` | \`${diff.candidate.model_family}\` |`);
  lines.push(
    `| Profile | \`${diff.baseline.profile_name ?? '(none)'}\` | \`${diff.candidate.profile_name ?? '(none)'}\` |`
  );
  lines.push(
    `| Dataset | \`${escapeMdCell(diff.baseline.dataset_path)}\` | \`${escapeMdCell(diff.candidate.dataset_path)}\` |`
  );
  lines.push(`| Samples | ${diff.baseline.num_samples} | ${diff.candidate.num_samples} |`);
  lines.push(`| Features | ${diff.baseline.num_features} | ${diff.candidate.num_features} |`);
  lines.push(
    `| Dropped Missing Rows | ${diff.baseline.dropped_rows_missing_values} | ${diff.candidate.dropped_rows_missing_values} |`
  );
  lines.push(
    `| Metrics Profile | \`${diff.baseline.metrics_profile}\` | \`${diff.candidate.metrics_profile}\` |`
  );
  lines.push(
    `| Run Metadata | \`${escapeMdCell(path.posix.join(diff.baseline.run_dir, ARTIFACT_FILENAMES.RUN_JSON))}\` | \`${escapeMdCell(path.posix.join(diff.candidate.run_dir, ARTIFACT_FILENAMES.RUN_JSON))}\` |`
  );
  lines.push('');

  lines.push('## Metric Deltas (Candidate − Baseline)');
  lines.push('');
  lines.push('| Metric | Baseline (A) | Candidate (B) | Delta (B − A) |');
  lines.push('| --- | --- | --- | --- |');
  for (const d of diff.metric_deltas) {
    lines.push(
      `| \`${d.metric}\` | ${formatMetricVal(d.metric, d.baseline)} | ${formatMetricVal(d.metric, d.candidate)} | ${formatMetricDeltaCell(d)} |`
    );
  }
  lines.push('');

  lines.push('## Hyperparameter Differences');
  lines.push('');
  if (diff.hyperparameter_diffs.length === 0) {
    lines.push('No recorded hyperparameter differences between these runs.');
  } else {
    lines.push('| Hyperparameter | Baseline (A) | Candidate (B) |');
    lines.push('| --- | --- | --- |');
    for (const hp of diff.hyperparameter_diffs) {
      const bStr = hp.baseline_value === undefined ? '_(default)_' : `\`${escapeMdCell(JSON.stringify(hp.baseline_value))}\``;
      const cStr = hp.candidate_value === undefined ? '_(default)_' : `\`${escapeMdCell(JSON.stringify(hp.candidate_value))}\``;
      lines.push(`| \`${escapeMdCell(hp.name)}\` | ${bStr} | ${cStr} |`);
    }
  }
  lines.push('');

  return lines.join('\n');
}

interface CompareRunPickItem extends vscode.QuickPickItem {
  entry: IndexEntry;
}

function makePickItem(entry: IndexEntry, badge?: string): CompareRunPickItem {
  const acc = entry.summary.final_metrics.accuracy;
  const accText = typeof acc === 'number' ? ` | Acc: ${(acc * 100).toFixed(1)}%` : '';
  return {
    label: `${entry.status === 'succeeded' ? '$(check)' : '$(error)'} ${entry.run_id}`,
    description: badge ? `${entry.name} (${badge})` : entry.name,
    detail: `Preset: ${entry.preset_id} | Device: ${entry.summary.device}${accText}`,
    entry,
  };
}

/**
 * Interactive VS Code command wrapper for `runforge.compareRuns`.
 */
export async function compareRunsInteractive(): Promise<void> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    vscode.window.showErrorMessage('Please open a workspace folder first.');
    return;
  }
  const workspaceRoot = folders[0].uri.fsPath;

  let runs: IndexEntry[];
  try {
    runs = await getRecentRuns(workspaceRoot, 50);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    vscode.window.showErrorMessage(`Failed to read run index: ${msg}`);
    return;
  }

  if (runs.length < 2) {
    vscode.window.showInformationMessage(
      'At least two indexed runs are required to compare runs. Train another model or run "RunForge: Recover Index".'
    );
    return;
  }

  // Default logical flow: second-newest run = Baseline (A), newest run = Candidate (B)
  const baselineItems = runs.map((entry, idx) =>
    makePickItem(entry, idx === 1 ? 'suggested baseline' : idx === 0 ? 'latest' : undefined)
  );
  // Put suggested baseline first for 1-keystroke Enter flow
  if (baselineItems.length >= 2) {
    const [latestItem, secondItem, ...rest] = baselineItems;
    baselineItems.splice(0, baselineItems.length, secondItem, latestItem, ...rest);
  }

  const baselinePick = await vscode.window.showQuickPick(baselineItems, {
    title: 'RunForge: Compare Runs (Step 1 of 2 — Select Baseline Run A)',
    placeHolder: 'Choose the baseline run (A)',
    matchOnDescription: true,
    matchOnDetail: true,
  });
  if (!baselinePick) {
    return;
  }

  const candidateItems = runs
    .filter((entry) => entry.run_id !== baselinePick.entry.run_id)
    .map((entry, idx) => makePickItem(entry, idx === 0 ? 'latest candidate' : undefined));

  const candidatePick = await vscode.window.showQuickPick(candidateItems, {
    title: 'RunForge: Compare Runs (Step 2 of 2 — Select Candidate Run B)',
    placeHolder: `Comparing against baseline ${baselinePick.entry.run_id}`,
    matchOnDescription: true,
    matchOnDetail: true,
  });
  if (!candidatePick) {
    return;
  }

  const diffResult = await compareTwoRuns(
    workspaceRoot,
    baselinePick.entry.run_dir,
    candidatePick.entry.run_dir
  );
  if (!diffResult.ok) {
    vscode.window.showErrorMessage(getActionableMessage(diffResult.error));
    return;
  }

  const markdown = renderRunComparisonMarkdown(diffResult.value);
  const doc = await vscode.workspace.openTextDocument({
    language: 'markdown',
    content: markdown,
  });
  await vscode.window.showTextDocument(doc, { preview: true });
}
