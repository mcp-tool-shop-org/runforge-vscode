/**
 * Export Latest Run as Markdown
 *
 * Generates a formatted markdown summary of the latest training run,
 * writes it to the run directory, and opens it in the editor.
 */

import * as vscode from 'vscode';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  getLatestRunEntry,
  getLatestRunMetadataSafe,
  surfaceOrphanBannerIfAny,
} from './metadata-command.js';
import { exists, getLatestRunDirAsync, resolveContainedPath } from './fs-safe.js';
import { escapeTableCell } from './render/escape.js';
import {
  ARTIFACT_FILENAMES,
  WORKSPACE_PATHS,
  type MetricsV1,
  type RunMetadata,
} from '../types.js';

/**
 * One entry in the interpretability.index.v1.json artifacts array.
 */
interface InterpIndexArtifact {
  name?: string;
  type?: string;
  present?: boolean;
}

/**
 * Narrow shape of interpretability.index.v1.json — only the fields we read.
 */
interface InterpIndex {
  /** Legacy array form. */
  artifacts?: InterpIndexArtifact[];
  /** Canonical form written by python/ml_runner/interpretability_index.py. */
  available_artifacts?: Record<string, { schema_version?: string } | undefined>;
}

/**
 * Safely read and parse a JSON file as type T, returning null on any error.
 */
async function readJsonSafe<T>(filePath: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf-8')) as T;
  } catch {
    return null;
  }
}

/**
 * Render a path relative to the workspace root, using forward slashes, so the
 * exported Markdown never leaks a machine-specific absolute path (drive letters
 * or OS user-home directory prefixes).
 *
 * - A path inside the workspace becomes a workspace-relative posix path
 *   (e.g. `.ml/runs/<id>/artifacts/model.pkl`).
 * - A path outside the workspace (e.g. a dataset on another volume) is reduced
 *   to its basename — the machine-specific prefix is redacted rather than
 *   written verbatim. `path.relative` would otherwise emit `../../..`-style
 *   traversals that still encode the absolute layout.
 * - A path that is already relative is normalised to forward slashes and
 *   returned unchanged.
 */
function toWorkspaceRelativePosix(targetPath: string, workspaceRoot: string): string {
  if (!path.isAbsolute(targetPath)) {
    return targetPath.replace(/\\/g, '/');
  }
  const rel = path.relative(workspaceRoot, targetPath);
  // Outside the workspace (empty, absolute, or climbing out) → redact to basename.
  if (rel === '' || path.isAbsolute(rel) || rel.startsWith('..')) {
    return path.basename(targetPath);
  }
  return rel.replace(/\\/g, '/');
}

/**
 * Build the markdown content from run data.
 *
 * All user-controlled strings (class labels, artifact names, filenames) are
 * passed through {@link escapeTableCell} so that an embedded `|` cannot break
 * markdown table column alignment.
 */
async function buildMarkdown(
  metadata: RunMetadata,
  metricsV1: MetricsV1 | null,
  interpIndex: InterpIndex | null,
  runDir: string,
  workspaceRoot: string
): Promise<string> {
  // Render the run directory relative to the workspace so artifact rows never
  // embed an absolute local/home path.
  const runDirRel = toWorkspaceRelativePosix(runDir, workspaceRoot);
  const lines: string[] = [];

  // Title
  lines.push(`# Run Summary: ${metadata.run_id}`);
  lines.push('');

  // Timestamps
  lines.push('## Overview');
  lines.push('');
  lines.push(`| Field | Value |`);
  lines.push(`|-------|-------|`);
  lines.push(`| Run ID | \`${escapeTableCell(metadata.run_id)}\` |`);
  lines.push(`| RunForge Version | ${escapeTableCell(metadata.runforge_version)} |`);
  lines.push(`| Created | ${escapeTableCell(metadata.created_at)} |`);
  lines.push(`| Label Column | \`${escapeTableCell(metadata.label_column)}\` |`);
  lines.push(`| Samples | ${metadata.num_samples} |`);
  lines.push(`| Features | ${metadata.num_features} |`);
  if (metadata.dropped_rows_missing_values > 0) {
    lines.push(`| Dropped Rows (missing) | ${metadata.dropped_rows_missing_values} |`);
  }
  lines.push('');

  // Dataset
  lines.push('## Dataset');
  lines.push('');
  lines.push(`| Field | Value |`);
  lines.push(`|-------|-------|`);
  // Relativize/redact the dataset path so an absolute local/home path never
  // leaks into the exported file.
  lines.push(`| Path | \`${escapeTableCell(toWorkspaceRelativePosix(metadata.dataset.path, workspaceRoot))}\` |`);
  lines.push(`| SHA-256 | \`${escapeTableCell(metadata.dataset.fingerprint_sha256.slice(0, 16))}...\` |`);
  lines.push('');

  // Base metrics from run.json
  lines.push('## Metrics');
  lines.push('');
  if (metadata.metrics) {
    lines.push(`| Metric | Value |`);
    lines.push(`|--------|-------|`);
    lines.push(`| Accuracy | ${(metadata.metrics.accuracy * 100).toFixed(2)}% |`);
    lines.push('');
  }

  // Detailed metrics from metrics.v1.json
  if (metricsV1) {
    lines.push('### Detailed Metrics (v1)');
    lines.push('');
    const profile = metricsV1.metrics_profile ?? 'unknown';
    lines.push(`**Profile:** ${profile}`);
    lines.push('');
    lines.push(`| Metric | Value |`);
    lines.push(`|--------|-------|`);
    if (metricsV1.accuracy !== undefined) {
      lines.push(`| Accuracy | ${(metricsV1.accuracy * 100).toFixed(2)}% |`);
    }
    if (metricsV1.precision_macro !== undefined) {
      lines.push(`| Precision (macro) | ${(metricsV1.precision_macro * 100).toFixed(2)}% |`);
    }
    if (metricsV1.recall_macro !== undefined) {
      lines.push(`| Recall (macro) | ${(metricsV1.recall_macro * 100).toFixed(2)}% |`);
    }
    if (metricsV1.f1_macro !== undefined) {
      lines.push(`| F1 (macro) | ${(metricsV1.f1_macro * 100).toFixed(2)}% |`);
    }
    if (metricsV1.roc_auc !== undefined) {
      lines.push(`| ROC-AUC | ${(metricsV1.roc_auc * 100).toFixed(2)}% |`);
    }
    if (metricsV1.log_loss !== undefined) {
      lines.push(`| Log Loss | ${metricsV1.log_loss.toFixed(4)} |`);
    }
    lines.push('');

    // Confusion matrix
    const cm = metricsV1.confusion_matrix;
    if (cm) {
      lines.push('### Confusion Matrix');
      lines.push('');
      const labels = metricsV1.class_labels;
      if (labels) {
        lines.push('| | ' + labels.map(l => `**${escapeTableCell(l)}**`).join(' | ') + ' |');
        lines.push('|' + '---|'.repeat(labels.length + 1));
        for (let i = 0; i < cm.length; i++) {
          lines.push(`| **${escapeTableCell(labels[i])}** | ${cm[i].join(' | ')} |`);
        }
      } else {
        for (const row of cm) {
          lines.push('| ' + row.join(' | ') + ' |');
        }
      }
      lines.push('');
    }
  }

  // Interpretability index
  if (interpIndex) {
    lines.push('## Interpretability');
    lines.push('');
    const artifacts: InterpIndexArtifact[] | undefined =
      interpIndex.artifacts ??
      (interpIndex.available_artifacts
        ? Object.entries(interpIndex.available_artifacts).map(([name, entry]) => ({
            name,
            type: entry?.schema_version,
            present: true,
          }))
        : undefined);
    if (artifacts && artifacts.length > 0) {
      lines.push(`| Artifact | Type | Status |`);
      lines.push(`|----------|------|--------|`);
      for (const artifact of artifacts) {
        const name = artifact.name ?? 'unknown';
        const type = artifact.type ?? 'unknown';
        const present = artifact.present === true;
        lines.push(`| ${escapeTableCell(name)} | ${escapeTableCell(type)} | ${present ? 'Available' : 'Not available'} |`);
      }
      lines.push('');
    }
  }

  // Artifacts
  lines.push('## Artifacts');
  lines.push('');
  lines.push(`| File | Path |`);
  lines.push(`|------|------|`);
  if (metadata.artifacts?.model_pkl) {
    // Relativize defensively: the schema stores this relative-from-run-dir, but
    // redacting any absolute prefix keeps the "no absolute path" guarantee.
    lines.push(`| Model | \`${escapeTableCell(toWorkspaceRelativePosix(metadata.artifacts.model_pkl, workspaceRoot))}\` |`);
  }

  // List files in the run directory asynchronously.
  // If listing fails (permission, race, etc.), surface a note in the markdown
  // and log to the output channel rather than swallowing the error.
  try {
    const entries = await fs.readdir(runDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === ARTIFACT_FILENAMES.RUN_JSON || entry.name === 'run-summary.md') {
        continue;
      }
      if (entry.isFile()) {
        // Workspace-relative + posix: rendered output is OS-stable and carries
        // no absolute local/home prefix.
        lines.push(`| ${escapeTableCell(entry.name)} | \`${escapeTableCell(path.posix.join(runDirRel, entry.name))}\` |`);
      }
    }
    // Check artifacts subdirectory
    const artifactsDir = path.join(runDir, 'artifacts');
    if (await exists(artifactsDir)) {
      const artifactFiles = await fs.readdir(artifactsDir);
      for (const file of artifactFiles) {
        lines.push(`| artifacts/${escapeTableCell(file)} | \`${escapeTableCell(path.posix.join(runDirRel, 'artifacts', file))}\` |`);
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    lines.push(`| _error_ | \`Could not list run artifacts: ${escapeTableCell(message)}\` |`);
    // Also surface to the output channel for diagnosability.
    const channel = vscode.window.createOutputChannel('RunForge Export Markdown');
    channel.appendLine(`[export-markdown] Failed to list ${runDir}: ${message}`);
  }
  lines.push('');

  // Footer
  lines.push('---');
  lines.push(`*Generated by RunForge at ${new Date().toISOString()}*`);
  lines.push('');

  return lines.join('\n');
}

/**
 * Export the latest run as a markdown summary
 *
 * FT-BRIDGE-004a: surfaces the orphan banner up-front (before any work),
 * then suppresses the banner inside `getLatestRunMetadataSafe` so the user
 * only sees ONE warning per invocation.
 */
export async function exportLatestRunAsMarkdown(): Promise<void> {
  const workspaceFolders = vscode.workspace.workspaceFolders;
  if (!workspaceFolders || workspaceFolders.length === 0) {
    vscode.window.showErrorMessage('Please open a workspace folder first.');
    return;
  }

  const workspaceRoot = workspaceFolders[0].uri.fsPath;

  // FT-BRIDGE-004a: scan orphans concurrently with metadata & latest-entry reads.
  // Pass surfaceOrphanBanner: false to avoid double-firing the banner.
  const [, metaResult, latestEntry] = await Promise.all([
    surfaceOrphanBannerIfAny(workspaceRoot),
    getLatestRunMetadataSafe(workspaceRoot, { surfaceOrphanBanner: false }),
    getLatestRunEntry(workspaceRoot),
  ]);
  if (!metaResult.ok) {
    vscode.window.showInformationMessage(metaResult.message);
    return;
  }

  const metadata = metaResult.value;

  // Prefer the directory recorded by the latest indexed entry (contained inside
  // `<workspaceRoot>/.ml/runs`) so exported metrics/artifacts always match the
  // indexed run's metadata instead of drifting to whichever directory has the
  // newest mtime.
  let runDir: string | null = null;
  const runsRoot = path.join(workspaceRoot, WORKSPACE_PATHS.RUNS_DIR);
  if (latestEntry?.run_dir) {
    const candidate = resolveContainedPath(workspaceRoot, latestEntry.run_dir);
    if (
      candidate &&
      resolveContainedPath(runsRoot, candidate) !== null &&
      (await exists(candidate))
    ) {
      runDir = candidate;
    }
  }
  if (!runDir) {
    runDir = await getLatestRunDirAsync(workspaceRoot);
  }
  if (!runDir) {
    vscode.window.showErrorMessage('Could not locate run directory.');
    return;
  }

  // Load optional detailed files concurrently
  const [metricsV1, interpIndex] = await Promise.all([
    readJsonSafe<MetricsV1>(path.join(runDir, ARTIFACT_FILENAMES.METRICS_V1_JSON)),
    readJsonSafe<InterpIndex>(path.join(runDir, 'artifacts', ARTIFACT_FILENAMES.INTERPRETABILITY_INDEX_V1_JSON)),
  ]);

  // Build and write asynchronously
  const markdown = await buildMarkdown(metadata, metricsV1, interpIndex, runDir, workspaceRoot);
  const summaryPath = path.join(runDir, 'run-summary.md');
  await fs.writeFile(summaryPath, markdown, 'utf-8');

  // Open in editor
  const uri = vscode.Uri.file(summaryPath);
  await vscode.window.showTextDocument(uri, { preview: false });

  vscode.window.showInformationMessage(`Run summary saved to ${path.basename(runDir)}/run-summary.md`);
}
