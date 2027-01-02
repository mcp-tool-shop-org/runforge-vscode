/**
 * RunForge Extension
 * Push-button ML training with presets and indexed outputs
 *
 * Phase 2.2.1: Observability commands (inspect, metadata)
 * Phase 2.2.2: Artifact inspection
 */

import * as vscode from 'vscode';
import * as path from 'node:path';
import { executeRun, getOutputChannel, disposeOutputChannel, isRunning, setExtensionPath, killActiveRun, requestRunCancellation } from './runner/run-manager.js';
import { showRunsPicker } from './views/runs-picker.js';
import { inspectDataset, formatInspectResult } from './observability/inspect-command.js';
import { getLatestRunMetadataSafe, openMetadataInEditor } from './observability/metadata-command.js';
import { inspectArtifact, formatArtifactInspectResult, openInspectionInEditor } from './observability/artifact-inspect-command.js';
import { browseRuns } from './observability/browse-runs-command.js';
import { viewLatestMetricsV1 } from './observability/metrics-v1-command.js';
import { viewLatestFeatureImportance } from './observability/feature-importance-command.js';
import { viewLatestLinearCoefficients } from './observability/linear-coefficients-command.js';
import { viewLatestInterpretabilityIndex } from './observability/interpretability-index-command.js';
import { exportLatestRunAsMarkdown } from './observability/export-markdown-command.js';
import { recoverIndex } from './observability/recover-index-command.js';
import { compareRunsInteractive } from './observability/compare-runs-command.js';
import {
  selectWorkspaceDatasetInteractive,
  showQuickActionsMenu,
} from './views/quick-actions.js';
import { WORKSPACE_PATHS, type PresetId } from './types.js';

/** Extension path for bundled runner */
let extensionPath: string | undefined;

/**
 * Extension activation
 */
export function activate(context: vscode.ExtensionContext): void {
  console.log('RunForge extension activated');

  // Set extension path for bundled runner
  extensionPath = context.extensionPath;
  setExtensionPath(context.extensionPath);

  // Register commands
  context.subscriptions.push(
    vscode.commands.registerCommand('runforge.trainStandard', (uri?: vscode.Uri) => startTraining('std-train', uri)),
    vscode.commands.registerCommand('runforge.trainHighQuality', (uri?: vscode.Uri) => startTraining('hq-train', uri)),
    vscode.commands.registerCommand('runforge.openRuns', () => openRuns()),
    // Phase 2.2.1: Observability commands
    vscode.commands.registerCommand('runforge.inspectDataset', (uri?: vscode.Uri) => runInspectDataset(uri)),
    vscode.commands.registerCommand('runforge.openLatestMetadata', () => runOpenLatestMetadata()),
    // Phase 2.2.2: Artifact inspection
    vscode.commands.registerCommand('runforge.inspectArtifact', (uri?: vscode.Uri) => runInspectArtifact(uri)),
    // Phase 2.3: Browse runs
    vscode.commands.registerCommand('runforge.browseRuns', () => runBrowseRuns()),
    // Phase 3.3: View metrics v1
    vscode.commands.registerCommand('runforge.viewMetricsV1', () => viewLatestMetricsV1()),
    // Phase 3.4: View feature importance
    vscode.commands.registerCommand('runforge.viewFeatureImportance', () => viewLatestFeatureImportance()),
    // Phase 3.5: View linear coefficients
    vscode.commands.registerCommand('runforge.viewLinearCoefficients', () => viewLatestLinearCoefficients()),
    // Phase 3.6: View interpretability index
    vscode.commands.registerCommand('runforge.viewInterpretabilityIndex', () => viewLatestInterpretabilityIndex()),
    // Export run summary as markdown
    vscode.commands.registerCommand('runforge.exportRunMarkdown', () => exportLatestRunAsMarkdown()),
    // Keep the palette available when the user dismisses the progress notification.
    vscode.commands.registerCommand('runforge.cancelActiveRun', requestRunCancellation),
    // Phase 4 (FT-BACK-002): walk .ml/runs/, re-append unindexed runs to
    // .ml/outputs/index.json. Antidote to F-PY-B002 orphan-marker scenarios.
    vscode.commands.registerCommand('runforge.recoverIndex', () => recoverIndex()),
    // v1.3.0: Workspace CSV dataset selector, side-by-side run comparison, and Quick Actions hub
    vscode.commands.registerCommand('runforge.selectDataset', () => runSelectDataset()),
    vscode.commands.registerCommand('runforge.compareRuns', () => compareRunsInteractive()),
    vscode.commands.registerCommand('runforge.quickActions', () => runQuickActions())
  );
}

/**
 * Extension deactivation.
 * VS Code expects synchronous deactivate; killActiveRun fires SIGTERM (with
 * SIGKILL fallback on a timer) and returns immediately. We intentionally do
 * not await process exit — the OS reaps the child after SIGKILL.
 */
export function deactivate(): void {
  killActiveRun('extension deactivated');
  disposeOutputChannel();
}

/**
 * Start a training run with the given preset
 */
async function startTraining(presetId: PresetId, resourceUri?: vscode.Uri): Promise<void> {
  // Check for workspace
  const workspaceRoot = getWorkspaceRoot();
  if (!workspaceRoot) {
    vscode.window.showErrorMessage('Please open a workspace folder first.');
    return;
  }

  // Check if already running
  if (isRunning()) {
    vscode.window.showWarningMessage('A training run is already in progress.');
    return;
  }

  // Prompt for training name
  const name = await vscode.window.showInputBox({
    prompt: 'Training run name',
    placeHolder: 'run',
    value: 'run',
    validateInput: (value) => {
      if (!value.trim()) {
        return 'Name cannot be empty';
      }
      return null;
    },
  });

  if (name === undefined) {
    return; // User cancelled
  }

  // Prompt for seed (optional)
  const seedInput = await vscode.window.showInputBox({
    prompt: 'Random seed (optional, leave blank for auto)',
    placeHolder: '42',
    validateInput: (value) => {
      if (value && !/^\d+$/.test(value)) {
        return 'Seed must be a positive integer';
      }
      return null;
    },
  });

  if (seedInput === undefined) {
    return; // User cancelled
  }

  const seed = seedInput ? parseInt(seedInput, 10) : undefined;

  // Phase 4 (FT-BACK-001): wrap the run in `withProgress` so the user has a
  // cancel surface (the X on the progress notification fires the
  // CancellationToken). The token + progress reporter both flow into
  // executeRun; the reporter receives the "Cancelling… Ns" countdown that
  // Python's `cancelling` events drive (per Q6).
  const explicitDatasetPath =
    resourceUri && typeof resourceUri.fsPath === 'string' && resourceUri.fsPath.length > 0
      ? resourceUri.fsPath
      : undefined;

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `RunForge: training "${name.trim()}"`,
      cancellable: true,
    },
    async (progress, token) => {
      await executeRun(
        workspaceRoot,
        presetId,
        name.trim(),
        seed,
        explicitDatasetPath,
        token,
        progress
      );
    }
  );
}

/**
 * Open the runs picker
 */
async function openRuns(): Promise<void> {
  const workspaceRoot = getWorkspaceRoot();
  if (!workspaceRoot) {
    vscode.window.showErrorMessage('Please open a workspace folder first.');
    return;
  }

  await showRunsPicker(workspaceRoot);
}

/**
 * Get the workspace root folder
 */
function getWorkspaceRoot(): string | undefined {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return undefined;
  }
  return folders[0].uri.fsPath;
}

/**
 * Phase 2.2.1: Inspect dataset command
 */
async function runInspectDataset(resourceUri?: vscode.Uri): Promise<void> {
  const workspaceRoot = getWorkspaceRoot();
  if (!workspaceRoot) {
    vscode.window.showErrorMessage('Please open a workspace folder first.');
    return;
  }
  if (vscode.workspace.isTrusted === false) {
    vscode.window.showErrorMessage(
      'RunForge: Trust this workspace before inspecting datasets with Python.'
    );
    return;
  }

  // Get Python path and optional dataset path from config
  const config = vscode.workspace.getConfiguration('runforge');
  const pythonPath = config.get<string>('pythonPath', 'python');

  // Precedence: Explorer context Uri -> `runforge.datasetPath` setting -> RUNFORGE_DATASET env var -> file picker
  let datasetPath =
    (resourceUri && typeof resourceUri.fsPath === 'string' && resourceUri.fsPath.length > 0
      ? resourceUri.fsPath
      : '') ||
    config.get<string>('datasetPath', '').trim() ||
    process.env.RUNFORGE_DATASET;

  if (!datasetPath) {
    const fileUri = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      filters: {
        'CSV Files': ['csv'],
        'All Files': ['*'],
      },
      title: 'Select Dataset to Inspect',
    });

    if (!fileUri || fileUri.length === 0) {
      return; // User cancelled
    }

    datasetPath = fileUri[0].fsPath;
  }

  // Get runner path
  if (!extensionPath) {
    vscode.window.showErrorMessage('Extension path not available.');
    return;
  }
  const runnerPath = path.join(extensionPath, 'python', 'ml_runner');

  const channel = getOutputChannel();
  channel.show(true);
  channel.appendLine('');
  channel.appendLine('Inspecting dataset...');

  const configuredRunnerModule = config.get<string>('mlRunnerModule', 'ml_runner').trim();

  try {
    const result =
      configuredRunnerModule && configuredRunnerModule !== 'ml_runner'
        ? await inspectDataset(pythonPath, runnerPath, datasetPath, 'label', configuredRunnerModule)
        : await inspectDataset(pythonPath, runnerPath, datasetPath);

    channel.appendLine(formatInspectResult(result));

    if (!result.label_present) {
      vscode.window.showWarningMessage(
        `Label column '${result.label_column}' not found in dataset. Available columns: ${result.columns.join(', ')}`
      );
    } else {
      vscode.window.showInformationMessage(
        `Dataset: ${result.num_rows} rows, ${result.num_features_excluding_label} features`
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    channel.appendLine(`ERROR: ${message}`);
    vscode.window.showErrorMessage(`Dataset inspection failed: ${message}`);
  }
}

/**
 * Phase 2.2.1: Open latest run metadata command
 *
 * Phase 2.3: Updated to use fs-safe for consistent error handling.
 */
async function runOpenLatestMetadata(): Promise<void> {
  const workspaceRoot = getWorkspaceRoot();
  if (!workspaceRoot) {
    vscode.window.showErrorMessage('Please open a workspace folder first.');
    return;
  }

  const result = await getLatestRunMetadataSafe(workspaceRoot);

  if (!result.ok) {
    vscode.window.showInformationMessage(result.message);
    return;
  }

  await openMetadataInEditor(result.value);
}

/**
 * Phase 2.2.2: Inspect model artifact command
 */
async function runInspectArtifact(resourceUri?: vscode.Uri): Promise<void> {
  const workspaceRoot = getWorkspaceRoot();
  if (!workspaceRoot) {
    vscode.window.showErrorMessage('Please open a workspace folder first.');
    return;
  }
  if (vscode.workspace.isTrusted === false) {
    vscode.window.showErrorMessage(
      'RunForge: Trust this workspace before inspecting model artifacts.'
    );
    return;
  }

  let artifactPath =
    resourceUri && typeof resourceUri.fsPath === 'string' && resourceUri.fsPath.length > 0
      ? resourceUri.fsPath
      : undefined;

  if (!artifactPath) {
    // Prompt user to select model.pkl file
    const fileUri = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: false,
      filters: {
        'Model Files': ['pkl'],
        'All Files': ['*'],
      },
      title: 'Select Model Artifact to Inspect',
      defaultUri: vscode.Uri.file(path.join(workspaceRoot, WORKSPACE_PATHS.ML_ROOT)),
    });

    if (!fileUri || fileUri.length === 0) {
      return; // User cancelled
    }

    artifactPath = fileUri[0].fsPath;
  }

  // Get Python path from config
  const config = vscode.workspace.getConfiguration('runforge');
  const pythonPath = config.get<string>('pythonPath', 'python');

  // Get runner path
  if (!extensionPath) {
    vscode.window.showErrorMessage('Extension path not available.');
    return;
  }
  const runnerPath = path.join(extensionPath, 'python', 'ml_runner');

  const channel = getOutputChannel();
  channel.show(true);
  channel.appendLine('');
  channel.appendLine('Inspecting model artifact...');

  try {
    const result = await inspectArtifact(pythonPath, runnerPath, artifactPath, workspaceRoot);

    channel.appendLine(formatArtifactInspectResult(result));

    // Open JSON in editor
    await openInspectionInEditor(result);

    vscode.window.showInformationMessage(
      `Pipeline: ${result.step_count} steps, preprocessing: ${result.has_preprocessing ? 'yes' : 'no'}`
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    channel.appendLine(`ERROR: ${message}`);
    vscode.window.showErrorMessage(`Artifact inspection failed: ${message}`);
  }
}

/**
 * Phase 2.3: Browse runs command
 */
async function runBrowseRuns(): Promise<void> {
  const workspaceRoot = getWorkspaceRoot();
  if (!workspaceRoot) {
    vscode.window.showErrorMessage('Please open a workspace folder first.');
    return;
  }

  // Get Python path from config
  const config = vscode.workspace.getConfiguration('runforge');
  const pythonPath = config.get<string>('pythonPath', 'python');

  // Get runner path
  if (!extensionPath) {
    vscode.window.showErrorMessage('Extension path not available.');
    return;
  }
  const runnerPath = path.join(extensionPath, 'python', 'ml_runner');

  const channel = getOutputChannel();

  await browseRuns(workspaceRoot, pythonPath, runnerPath, channel);
}

/**
 * v1.3.0: Select workspace CSV dataset command
 */
async function runSelectDataset(): Promise<void> {
  const workspaceRoot = getWorkspaceRoot();
  if (!workspaceRoot) {
    vscode.window.showErrorMessage('Please open a workspace folder first.');
    return;
  }
  await selectWorkspaceDatasetInteractive(workspaceRoot);
}

/**
 * v1.3.0: Quick Actions command hub
 */
async function runQuickActions(): Promise<void> {
  const workspaceRoot = getWorkspaceRoot();
  if (!workspaceRoot) {
    vscode.window.showErrorMessage('Please open a workspace folder first.');
    return;
  }
  await showQuickActionsMenu(workspaceRoot, isRunning());
}
