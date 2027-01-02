/**
 * Quick Actions Hub & Interactive Workspace Dataset Selector (`v1.3.0`)
 *
 * Follows `docs/CONTRACTS.md` Pattern #16:
 * - Pure descriptor builder (`buildQuickActionDescriptors`) tested directly without VS Code mocks.
 * - Thin interactive wrappers (`showQuickActionsMenu`, `selectWorkspaceDatasetInteractive`) route
 *   selections to registered `runforge.*` commands and workspace configuration.
 */

import * as vscode from 'vscode';
import * as path from 'node:path';
import {
  WORKSPACE_PATHS,
  type DiscoveredDataset,
  type ModelFamily,
  type TrainingProfile,
} from '../types.js';
import {
  discoverWorkspaceCsvFiles,
  formatDatasetQuickPickDetail,
} from '../workspace/dataset-picker.js';
import { getRecentRuns } from '../workspace/index-manager.js';

export interface QuickActionState {
  isRunning: boolean;
  modelFamily: ModelFamily;
  profile: TrainingProfile;
  configuredDatasetDisplay?: string;
  latestRunSummary?: string;
}

export interface QuickActionDescriptor {
  label: string;
  description: string;
  detail: string;
  command: string;
}

/**
 * Pure descriptor builder for `RunForge: Quick Actions` (`Ctrl+Alt+M`).
 */
export function buildQuickActionDescriptors(state: QuickActionState): {
  placeHolder: string;
  items: QuickActionDescriptor[];
} {
  const statusParts: string[] = [
    state.isRunning ? 'Training active' : `Model: ${state.modelFamily}`,
  ];
  if (state.profile) {
    statusParts.push(`Profile: ${state.profile}`);
  }
  statusParts.push(
    `Dataset: ${state.configuredDatasetDisplay ? state.configuredDatasetDisplay : '(prompt on run)'}`
  );
  if (state.latestRunSummary) {
    statusParts.push(`Latest: ${state.latestRunSummary}`);
  }

  const items: QuickActionDescriptor[] = [];

  if (state.isRunning) {
    items.push({
      label: '$(stop-circle) Cancel Active Training',
      description: 'Ctrl+Alt+X',
      detail: 'Send graceful SIGTERM (5s window before SIGKILL) to the active training run',
      command: 'runforge.cancelActiveRun',
    });
  } else {
    items.push(
      {
        label: '$(play) Train (Standard)',
        description: 'Ctrl+Alt+R',
        detail: `Run deterministic std-train preset (${state.modelFamily})`,
        command: 'runforge.trainStandard',
      },
      {
        label: '$(star) Train (High Quality)',
        description: 'hq-train',
        detail: `Run high-iteration hq-train preset (${state.modelFamily})`,
        command: 'runforge.trainHighQuality',
      },
      {
        label: '$(database) Select Workspace Dataset',
        description: state.configuredDatasetDisplay || 'scan *.csv',
        detail: 'Discover CSV files in this workspace (with header & label-column preview) and set runforge.datasetPath',
        command: 'runforge.selectDataset',
      },
      {
        label: '$(search) Inspect Dataset',
        description: 'read-only preflight',
        detail: 'Validate row count, feature columns, SHA-256 fingerprint, and label column before training',
        command: 'runforge.inspectDataset',
      }
    );
  }

  items.push(
    {
      label: '$(list-unordered) Browse Runs',
      description: WORKSPACE_PATHS.INDEX_FILE,
      detail: 'Inspect run summaries, diagnostics, pipeline steps, and dataset fingerprints',
      command: 'runforge.browseRuns',
    },
    {
      label: '$(diff) Compare Runs',
      description: 'side-by-side diff',
      detail: 'Compare accuracy, F1, ROC-AUC, log loss, dataset SHA-256 provenance, and hyperparameters across two runs',
      command: 'runforge.compareRuns',
    },
    {
      label: '$(graph) View Latest Metrics',
      description: 'metrics.v1.json',
      detail: 'Open formatted accuracy, precision, recall, F1, and confusion matrix for the latest run',
      command: 'runforge.viewMetricsV1',
    },
    {
      label: '$(list-tree) View Latest Interpretability Index',
      description: 'interpretability.index.v1.json',
      detail: 'Inspect unified links to feature importance (Random Forest) or standardized linear coefficients',
      command: 'runforge.viewInterpretabilityIndex',
    },
    {
      label: '$(markdown) Export Latest Run as Markdown',
      description: 'run-summary.md',
      detail: 'Write a shareable, path-redacted Markdown report into the latest run directory',
      command: 'runforge.exportRunMarkdown',
    },
    {
      label: '$(refresh) Recover Index',
      description: 'idempotent repair',
      detail: `Scan ${WORKSPACE_PATHS.RUNS_DIR}/ and re-append any unindexed run.json records to ${WORKSPACE_PATHS.INDEX_FILE}`,
      command: 'runforge.recoverIndex',
    }
  );

  return {
    placeHolder: statusParts.join(' · '),
    items,
  };
}

interface DatasetPickItem extends vscode.QuickPickItem {
  action: 'pick-workspace' | 'browse-dialog' | 'clear';
  dataset?: DiscoveredDataset;
}

/**
 * Interactive command for `runforge.selectDataset`: discovers workspace `.csv` files,
 * previews column count + `"label"` presence, and stores the chosen path in `runforge.datasetPath`.
 */
export async function selectWorkspaceDatasetInteractive(workspaceRoot: string): Promise<string | undefined> {
  const config = vscode.workspace.getConfiguration('runforge');
  const currentPath = config.get<string>('datasetPath', '').trim();

  const discovered = await discoverWorkspaceCsvFiles(workspaceRoot);
  const items: DatasetPickItem[] = discovered.map((ds) => {
    const isCurrent =
      currentPath.length > 0 && path.resolve(currentPath) === path.resolve(ds.absolute_path);
    return {
      label: `${ds.has_label_column ? '$(database)' : '$(warning)'} ${ds.relative_path}`,
      description: isCurrent ? '(active)' : undefined,
      detail: formatDatasetQuickPickDetail(ds),
      action: 'pick-workspace',
      dataset: ds,
    };
  });

  items.push({
    label: '$(folder-opened) Browse for CSV file...',
    description: 'open file dialog',
    detail: 'Choose a CSV file from another folder',
    action: 'browse-dialog',
  });

  if (currentPath.length > 0) {
    items.push({
      label: '$(clear-all) Clear configured dataset path',
      description: path.basename(currentPath),
      detail: 'Reset runforge.datasetPath to empty (prompt on run)',
      action: 'clear',
    });
  }

  const picked = await vscode.window.showQuickPick(items, {
    title: 'RunForge: Select Workspace Dataset',
    placeHolder:
      discovered.length > 0
        ? `Found ${discovered.length} CSV file${discovered.length === 1 ? '' : 's'} in workspace`
        : 'No CSV files found in workspace root — browse to select a CSV',
    matchOnDescription: true,
    matchOnDetail: true,
  });

  if (!picked) {
    return undefined;
  }

  let nextPath: string | undefined;
  if (picked.action === 'pick-workspace' && picked.dataset) {
    nextPath = picked.dataset.absolute_path;
  } else if (picked.action === 'browse-dialog') {
    const uris = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      defaultUri: vscode.Uri.file(workspaceRoot),
      filters: {
        'CSV Files': ['csv'],
        'All Files': ['*'],
      },
      title: 'Select Dataset CSV for RunForge',
    });
    if (!uris || uris.length === 0) {
      return undefined;
    }
    nextPath = uris[0].fsPath;
  } else if (picked.action === 'clear') {
    nextPath = '';
  }

  if (nextPath === undefined) {
    return undefined;
  }

  // `runforge.datasetPath` has `"scope": "machine-overridable"` in v1.3.0 so workspace settings work cleanly;
  // fall back to Global if workspace settings cannot be written (e.g. single-file or restricted mode).
  try {
    await config.update('datasetPath', nextPath, vscode.ConfigurationTarget.Workspace);
  } catch {
    await config.update('datasetPath', nextPath, vscode.ConfigurationTarget.Global);
  }

  if (nextPath === '') {
    vscode.window.showInformationMessage('RunForge: Cleared configured dataset path.');
  } else {
    vscode.window.showInformationMessage(`RunForge: Active dataset set to ${path.basename(nextPath)}.`);
  }

  return nextPath;
}

/**
 * Interactive command for `runforge.quickActions`.
 */
export async function showQuickActionsMenu(
  workspaceRoot: string,
  running: boolean
): Promise<void> {
  const config = vscode.workspace.getConfiguration('runforge');
  const modelFamily = config.get<ModelFamily>('modelFamily', 'logistic_regression');
  const profile = config.get<TrainingProfile>('profile', '');
  const configuredDataset = config.get<string>('datasetPath', '').trim();

  let latestSummary: string | undefined;
  try {
    const recent = await getRecentRuns(workspaceRoot, 1);
    if (recent.length > 0) {
      const latest = recent[0];
      const acc = latest.summary.final_metrics.accuracy;
      latestSummary =
        typeof acc === 'number'
          ? `${latest.run_id} (${(acc * 100).toFixed(1)}% acc)`
          : `${latest.run_id} (${latest.status})`;
    }
  } catch {
    // Ignore missing/unreadable index in quick menu header
  }

  const { placeHolder, items } = buildQuickActionDescriptors({
    isRunning: running,
    modelFamily,
    profile,
    configuredDatasetDisplay: configuredDataset ? path.basename(configuredDataset) : undefined,
    latestRunSummary: latestSummary,
  });

  const selected = await vscode.window.showQuickPick(items, {
    title: 'RunForge — Quick Actions',
    placeHolder,
    matchOnDescription: true,
    matchOnDetail: true,
  });

  if (selected) {
    await vscode.commands.executeCommand(selected.command);
  }
}
