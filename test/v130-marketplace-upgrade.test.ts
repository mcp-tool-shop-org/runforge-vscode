/**
 * RunForge v1.3.0 Marketplace Upgrade Tests
 *
 * Exercises production call chains per `docs/CONTRACTS.md` Rule 5, Pattern #16, and Pattern #17:
 * 1. `src/workspace/dataset-picker.ts`: CSV header parsing (UTF-8 BOM, quoted commas), workspace CSV
 *    discovery skipping `.ml`/`node_modules`/`site`, POSIX relative paths, and QuickPick detail formatting.
 * 2. `src/observability/compare-runs-command.ts`: side-by-side `compareTwoRuns` + `renderRunComparisonMarkdown`
 *    on real on-disk `run.json` + `metrics.v1.json` fixtures (same-dataset provenance, cross-dataset warning,
 *    `log_loss` lower-is-better vs accuracy higher-is-better, hyperparameter diffs, workspace escape rejection,
 *    and external host path redaction).
 * 3. `src/views/quick-actions.ts`: `buildQuickActionDescriptors` idle vs active-run menu states.
 * 4. Explorer `vscode.Uri` forwarding in `extension.ts` for `.csv` (`trainStandard`, `inspectDataset`)
 *    and `.pkl` (`inspectArtifact`), plus `package.json` `capabilities.untrustedWorkspaces` contract.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

const vsc = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown> | unknown>();
  const state = {
    workspaceFolders: [{ uri: { fsPath: 'C:/work/proj' } }] as
      | Array<{ uri: { fsPath: string } }>
      | undefined,
    isTrusted: true,
    storedDataset: '',
  };
  return {
    handlers,
    state,
    registerCommand: vi.fn((id: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(id, fn);
      return { dispose: vi.fn(), id };
    }),
    executeCommand: vi.fn().mockResolvedValue(undefined),
    showErrorMessage: vi.fn(),
    showWarningMessage: vi.fn(),
    showInformationMessage: vi.fn(),
    showInputBox: vi.fn(),
    showOpenDialog: vi.fn(),
    showQuickPick: vi.fn(),
    showTextDocument: vi.fn().mockResolvedValue(undefined),
    openTextDocument: vi.fn(async (doc: { content: string; language?: string }) => doc),
    withProgress: vi.fn(async (_opts: unknown, cb: (p: unknown, t: unknown) => unknown) =>
      cb({ report: vi.fn() }, { isCancellationRequested: false })
    ),
    configGet: vi.fn((k: string, dflt: unknown) =>
      k === 'datasetPath' && state.storedDataset !== '' ? state.storedDataset : dflt
    ),
    configUpdate: vi.fn(async (_k: string, val: string) => {
      state.storedDataset = val;
    }),
    channel: { show: vi.fn(), appendLine: vi.fn() },
    executeRun: vi.fn().mockResolvedValue(undefined),
    inspectDataset: vi.fn().mockResolvedValue({
      label_present: true,
      label_column: 'label',
      columns: ['a', 'label'],
      num_rows: 10,
      num_features_excluding_label: 1,
    }),
    inspectArtifact: vi.fn().mockResolvedValue({ step_count: 2, has_preprocessing: true }),
    openInspectionInEditor: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock('vscode', () => ({
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  ProgressLocation: { Notification: 15 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  Uri: { file: (p: string) => ({ fsPath: p, scheme: 'file' }) },
  commands: {
    registerCommand: vsc.registerCommand,
    executeCommand: vsc.executeCommand,
  },
  window: {
    showErrorMessage: vsc.showErrorMessage,
    showWarningMessage: vsc.showWarningMessage,
    showInformationMessage: vsc.showInformationMessage,
    showInputBox: vsc.showInputBox,
    showOpenDialog: vsc.showOpenDialog,
    showQuickPick: vsc.showQuickPick,
    showTextDocument: vsc.showTextDocument,
    withProgress: vsc.withProgress,
    createOutputChannel: () => vsc.channel,
    createStatusBarItem: () => ({
      name: '',
      text: '',
      tooltip: '',
      command: '',
      accessibilityInformation: undefined,
      show: vi.fn(),
      hide: vi.fn(),
      dispose: vi.fn(),
    }),
  },
  workspace: {
    get isTrusted() {
      return vsc.state.isTrusted;
    },
    get workspaceFolders() {
      return vsc.state.workspaceFolders;
    },
    openTextDocument: vsc.openTextDocument,
    getConfiguration: () => ({
      get: vsc.configGet,
      update: vsc.configUpdate,
    }),
  },
}));

vi.mock('../src/runner/run-manager.js', () => ({
  executeRun: vsc.executeRun,
  getOutputChannel: () => vsc.channel,
  disposeOutputChannel: vi.fn(),
  isRunning: () => false,
  setExtensionPath: vi.fn(),
  killActiveRun: vi.fn(),
  requestRunCancellation: vi.fn(),
}));

vi.mock('../src/observability/inspect-command.js', () => ({
  inspectDataset: vsc.inspectDataset,
  formatInspectResult: () => 'OK',
}));

vi.mock('../src/observability/artifact-inspect-command.js', () => ({
  inspectArtifact: vsc.inspectArtifact,
  formatArtifactInspectResult: () => 'OK',
  openInspectionInEditor: vsc.openInspectionInEditor,
}));

import {
  discoverWorkspaceCsvFiles,
  formatDatasetQuickPickDetail,
  formatDatasetSize,
  inspectCsvHeaderPreview,
  parseCsvHeaderLine,
} from '../src/workspace/dataset-picker.js';
import {
  compareRunsInteractive,
  compareTwoRuns,
  renderRunComparisonMarkdown,
  sanitizeDatasetDisplayPath,
} from '../src/observability/compare-runs-command.js';
import {
  buildQuickActionDescriptors,
  selectWorkspaceDatasetInteractive,
  showQuickActionsMenu,
} from '../src/views/quick-actions.js';
import { ARTIFACT_FILENAMES, WORKSPACE_PATHS, type MetricsV1, type RunMetadata } from '../src/types.js';

let tempDirs: string[] = [];

function makeTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runforge-v130-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  tempDirs = [];
});

describe('v1.3.0 — Workspace CSV Dataset Discovery (src/workspace/dataset-picker.ts)', () => {
  it('parses CSV headers with UTF-8 BOM, quoted commas, and escaped quotes', () => {
    expect(parseCsvHeaderLine('\uFEFFsepal_len,"feature, two",label\r')).toEqual([
      'sepal_len',
      'feature, two',
      'label',
    ]);
    expect(parseCsvHeaderLine('   ')).toEqual([]);
  });

  it('discovers workspace CSVs with POSIX relative paths while skipping .ml, node_modules, and site', async () => {
    const ws = makeTempWorkspace();
    fs.mkdirSync(path.join(ws, 'data', 'nested'), { recursive: true });
    fs.mkdirSync(path.join(ws, WORKSPACE_PATHS.ML_ROOT, 'runs', 'r1'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'node_modules', 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'site', 'dist'), { recursive: true });

    fs.writeFileSync(path.join(ws, 'root.csv'), 'f1,f2,target\n1,2,0\n', 'utf-8');
    fs.writeFileSync(path.join(ws, 'data', 'nested', 'iris.csv'), 'f1,f2,label\n1,2,1\n', 'utf-8');
    // Ignored locations
    fs.writeFileSync(path.join(ws, WORKSPACE_PATHS.ML_ROOT, 'runs', 'r1', 'hidden.csv'), 'a,label\n1,0\n', 'utf-8');
    fs.writeFileSync(path.join(ws, 'node_modules', 'pkg', 'dep.csv'), 'a,label\n1,0\n', 'utf-8');
    fs.writeFileSync(path.join(ws, 'site', 'dist', 'doc.csv'), 'a,label\n1,0\n', 'utf-8');

    const discovered = await discoverWorkspaceCsvFiles(ws);
    expect(discovered.map((d) => d.relative_path)).toEqual([
      'data/nested/iris.csv',
      'root.csv',
    ]);

    expect(discovered[0].has_label_column).toBe(true);
    expect(discovered[0].columns).toEqual(['f1', 'f2', 'label']);
    expect(formatDatasetQuickPickDetail(discovered[0])).toContain('3 columns | ✓ "label" column present');

    expect(discovered[1].has_label_column).toBe(false);
    expect(formatDatasetQuickPickDetail(discovered[1])).toContain('⚠ no "label" column in header');

    expect(formatDatasetSize(512)).toBe('512 B');
    expect(formatDatasetSize(2048)).toBe('2.0 KB');
    expect(formatDatasetSize(3 * 1024 * 1024)).toBe('3.0 MB');

    const missingPreview = await inspectCsvHeaderPreview(path.join(ws, 'nonexistent.csv'));
    expect(missingPreview).toEqual({ columns: [], has_label_column: false });
  });
});

describe('v1.3.0 — Side-by-Side Run Comparison (src/observability/compare-runs-command.ts)', () => {
  function writeRunFixture(
    ws: string,
    runId: string,
    overrides: Partial<RunMetadata>,
    metricsV1?: MetricsV1
  ): string {
    const relRunDir = `${WORKSPACE_PATHS.RUNS_DIR}/${runId}`;
    const absRunDir = path.join(ws, WORKSPACE_PATHS.RUNS_DIR, runId);
    fs.mkdirSync(absRunDir, { recursive: true });

    const baseMeta: RunMetadata = {
      run_id: runId,
      runforge_version: '1.3.0',
      schema_version: 'run.v0.3.6',
      created_at: '2027-01-02T12:00:00Z',
      dataset: {
        path: path.join(ws, 'data', 'iris.csv'),
        fingerprint_sha256: 'a'.repeat(64),
      },
      label_column: 'label',
      model_family: 'logistic_regression',
      num_samples: 150,
      num_features: 4,
      dropped_rows_missing_values: 0,
      metrics: {
        accuracy: 0.9,
        num_samples: 150,
        num_features: 4,
      },
      metrics_v1: {
        schema_version: 'metrics.v1',
        metrics_profile: 'classification.proba.v1',
        artifact_path: ARTIFACT_FILENAMES.METRICS_V1_JSON,
      },
      artifacts: {
        model_pkl: 'artifacts/model.pkl',
        metrics_v1_json: ARTIFACT_FILENAMES.METRICS_V1_JSON,
      },
      ...overrides,
    };

    fs.writeFileSync(
      path.join(absRunDir, ARTIFACT_FILENAMES.RUN_JSON),
      JSON.stringify(baseMeta, null, 2),
      'utf-8'
    );

    if (metricsV1) {
      fs.writeFileSync(
        path.join(absRunDir, ARTIFACT_FILENAMES.METRICS_V1_JSON),
        JSON.stringify(metricsV1, null, 2),
        'utf-8'
      );
    }

    return relRunDir;
  }

  it('compares two runs with matching provenance, computes metric deltas (incl. log_loss direction), and renders POSIX paths', async () => {
    const ws = makeTempWorkspace();
    const runA = writeRunFixture(
      ws,
      '20270102-120000-base-1111',
      {
        model_family: 'logistic_regression',
        profile_name: 'fast',
        hyperparameters: [
          { name: 'C', value: 1.0, source: 'model_default' },
          { name: 'max_iter', value: 50, source: 'profile' },
        ],
      },
      {
        schema_version: 'metrics.v1',
        metrics_profile: 'classification.proba.v1',
        num_classes: 2,
        accuracy: 0.88,
        precision_macro: 0.87,
        recall_macro: 0.86,
        f1_macro: 0.865,
        confusion_matrix: [
          [44, 6],
          [6, 44],
        ],
        roc_auc: 0.92,
        log_loss: 0.31,
      }
    );

    const runB = writeRunFixture(
      ws,
      '20270102-120500-cand-2222',
      {
        model_family: 'random_forest',
        profile_name: 'thorough',
        hyperparameters: [
          { name: 'n_estimators', value: 200, source: 'profile' },
        ],
      },
      {
        schema_version: 'metrics.v1',
        metrics_profile: 'classification.proba.v1',
        num_classes: 2,
        accuracy: 0.94,
        precision_macro: 0.935,
        recall_macro: 0.93,
        f1_macro: 0.932,
        confusion_matrix: [
          [47, 3],
          [3, 47],
        ],
        roc_auc: 0.975,
        log_loss: 0.18,
      }
    );

    const res = await compareTwoRuns(ws, runA, runB);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.value.same_dataset_provenance).toBe(true);
    expect(res.value.baseline.dataset_path).toBe('data/iris.csv');
    expect(res.value.hyperparameter_diffs.map((d) => d.name)).toEqual(['C', 'max_iter', 'n_estimators']);

    const md = renderRunComparisonMarkdown(res.value);
    expect(md).toContain('Both runs trained on identical dataset bytes');
    expect(md).toContain('+6.00 pp (improved)');
    // log_loss dropped from 0.3100 to 0.1800 => -0.1300 (improved!)
    expect(md).toContain('-0.1300 (improved)');
    expect(md).toContain('.ml/runs/20270102-120000-base-1111/run.json');
    expect(md).not.toContain('\\');
  });

  it('warns on differing dataset SHA-256 provenance, redacts outside-workspace paths, and blocks path traversal', async () => {
    const ws = makeTempWorkspace();
    const runA = writeRunFixture(ws, 'run-a', {
      dataset: {
        path: '/external/secret-owner-folder/private_train.csv',
        fingerprint_sha256: '1'.repeat(64),
      },
    });
    const runB = writeRunFixture(ws, 'run-b', {
      dataset: {
        path: 'C:\\external\\secret-owner-folder\\new_train.csv',
        fingerprint_sha256: '2'.repeat(64),
      },
    });

    const res = await compareTwoRuns(ws, runA, runB);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.value.same_dataset_provenance).toBe(false);
    expect(res.value.baseline.dataset_path).toBe('private_train.csv');
    expect(res.value.candidate.dataset_path).toBe('new_train.csv');

    const md = renderRunComparisonMarkdown(res.value);
    expect(md).toContain('Warning — Dataset provenance differs');
    expect(md).not.toContain('secret-owner-folder');

    expect(sanitizeDatasetDisplayPath(ws, '')).toBe('(unknown)');

    const escaped = await compareTwoRuns(ws, '../outside', runB);
    expect(escaped.ok).toBe(false);
  });
});

describe('v1.3.0 — Quick Actions Descriptors & Manifest Capabilities', () => {
  it('switches top quick actions between idle training commands and active cancellation', () => {
    const idle = buildQuickActionDescriptors({
      isRunning: false,
      modelFamily: 'random_forest',
      profile: 'thorough',
      configuredDatasetDisplay: 'iris.csv',
      latestRunSummary: 'r1 (95.0% acc)',
    });
    expect(idle.placeHolder).toContain('Model: random_forest');
    expect(idle.placeHolder).toContain('Profile: thorough');
    expect(idle.placeHolder).toContain('Dataset: iris.csv');
    expect(idle.items[0].command).toBe('runforge.trainStandard');
    expect(idle.items.some((i) => i.command === 'runforge.selectDataset')).toBe(true);
    expect(idle.items.some((i) => i.command === 'runforge.compareRuns')).toBe(true);

    const active = buildQuickActionDescriptors({
      isRunning: true,
      modelFamily: 'logistic_regression',
      profile: '',
    });
    expect(active.placeHolder).toContain('Training active');
    expect(active.items[0].command).toBe('runforge.cancelActiveRun');
    expect(active.items.some((i) => i.command === 'runforge.trainStandard')).toBe(false);
  });

  it('declares capabilities.untrustedWorkspaces and Explorer .csv/.pkl context menus in package.json', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf-8')
    );
    expect(pkg.version).toBe('1.3.0');
    expect(pkg.capabilities?.untrustedWorkspaces?.supported).toBe('limited');
    expect(pkg.capabilities?.untrustedWorkspaces?.restrictedConfigurations).toEqual([
      'runforge.pythonPath',
      'runforge.datasetPath',
      'runforge.mlRunnerModule',
    ]);
    const explorerMenus = pkg.contributes?.menus?.['explorer/context'] ?? [];
    expect(explorerMenus.map((m: { command: string }) => m.command)).toEqual([
      'runforge.inspectDataset',
      'runforge.trainStandard',
      'runforge.trainHighQuality',
      'runforge.inspectArtifact',
    ]);
  });
});

describe('v1.3.0 — Explorer Uri argument forwarding in extension.ts', () => {
  beforeEach(() => {
    vi.resetModules();
    vsc.handlers.clear();
    vsc.executeRun.mockClear();
    vsc.inspectDataset.mockClear();
    vsc.inspectArtifact.mockClear();
    vsc.showOpenDialog.mockReset();
    vsc.showQuickPick.mockReset();
    vsc.showQuickPick.mockResolvedValue(undefined);
    vsc.showInputBox.mockReset();
    vsc.showInputBox.mockResolvedValueOnce('explorer-run').mockResolvedValueOnce('7');
    vsc.state.workspaceFolders = [{ uri: { fsPath: path.join('C:', 'work', 'proj') } }];
    vsc.state.isTrusted = true;
    vsc.state.storedDataset = '';
  });

  it('forwards Explorer .csv and .pkl resource Uri directly without opening showOpenDialog', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const ext = await import('../src/extension.js');
    ext.activate({ extensionPath: path.join('C:', 'ext', 'runforge'), subscriptions: [] } as never);

    const csvUri = { fsPath: path.join('C:', 'work', 'proj', 'data', 'iris.csv') };
    await vsc.handlers.get('runforge.trainStandard')!(csvUri);
    expect(vsc.executeRun).toHaveBeenCalledTimes(1);
    expect(vsc.executeRun.mock.calls[0][4]).toBe(csvUri.fsPath);

    await vsc.handlers.get('runforge.inspectDataset')!(csvUri);
    expect(vsc.showOpenDialog).not.toHaveBeenCalled();
    expect(vsc.inspectDataset).toHaveBeenCalledWith(
      'python',
      path.join('C:', 'ext', 'runforge', 'python', 'ml_runner'),
      csvUri.fsPath
    );

    const pklUri = { fsPath: path.join('C:', 'work', 'proj', '.ml', 'runs', 'r1', 'artifacts', 'model.pkl') };
    await vsc.handlers.get('runforge.inspectArtifact')!(pklUri);
    expect(vsc.showOpenDialog).not.toHaveBeenCalled();
    expect(vsc.inspectArtifact).toHaveBeenCalledWith(
      'python',
      path.join('C:', 'ext', 'runforge', 'python', 'ml_runner'),
      pklUri.fsPath,
      path.join('C:', 'work', 'proj')
    );

    // Also exercise runSelectDataset and runQuickActions wrappers
    await vsc.handlers.get('runforge.selectDataset')!();
    await vsc.handlers.get('runforge.quickActions')!();
  });
});

describe('v1.3.0 — Interactive QuickPick Flows (compareRunsInteractive, selectWorkspaceDatasetInteractive, showQuickActionsMenu)', () => {
  beforeEach(() => {
    vsc.showQuickPick.mockReset();
    vsc.showOpenDialog.mockReset();
    vsc.executeCommand.mockClear();
    vsc.showInformationMessage.mockClear();
    vsc.openTextDocument.mockClear();
    vsc.showTextDocument.mockClear();
    vsc.state.storedDataset = '';
  });

  it('drives selectWorkspaceDatasetInteractive (pick CSV + clear + browse) and showQuickActionsMenu end-to-end', async () => {
    const ws = makeTempWorkspace();
    vsc.state.workspaceFolders = [{ uri: { fsPath: ws } }];
    fs.writeFileSync(path.join(ws, 'sample.csv'), 'a,b,label\n1,2,0\n', 'utf-8');
    fs.mkdirSync(path.join(ws, WORKSPACE_PATHS.OUTPUTS_DIR), { recursive: true });
    fs.writeFileSync(
      path.join(ws, WORKSPACE_PATHS.INDEX_FILE),
      JSON.stringify({
        schema_version: '1.0.0',
        runs: [
          {
            run_id: '20270102-120000-r1-aaaa',
            created_at: '2027-01-02T12:00:00Z',
            name: 'r1',
            preset_id: 'std-train',
            status: 'succeeded',
            summary: { duration_ms: 120, final_metrics: { accuracy: 0.95 }, device: 'cpu' },
            run_dir: '.ml/runs/20270102-120000-r1-aaaa',
            dataset_fingerprint_sha256: 'a'.repeat(64),
            label_column: 'label',
            model_pkl: '.ml/runs/20270102-120000-r1-aaaa/artifacts/model.pkl',
          },
        ],
      }),
      'utf-8'
    );

    // 1. Pick discovered workspace CSV
    vsc.showQuickPick.mockImplementationOnce(async (items: Array<{ action: string }>) =>
      items.find((i) => i.action === 'pick-workspace')
    );
    const picked = await selectWorkspaceDatasetInteractive(ws);
    expect(picked).toBe(path.join(ws, 'sample.csv'));
    expect(vsc.state.storedDataset).toBe(path.join(ws, 'sample.csv'));

    // 2. Clear configured dataset path
    vsc.showQuickPick.mockImplementationOnce(async (items: Array<{ action: string }>) =>
      items.find((i) => i.action === 'clear')
    );
    const cleared = await selectWorkspaceDatasetInteractive(ws);
    expect(cleared).toBe('');
    expect(vsc.state.storedDataset).toBe('');

    // 3. Browse dialog fallback
    const externalCsv = path.join(ws, 'other.csv');
    vsc.showQuickPick.mockImplementationOnce(async (items: Array<{ action: string }>) =>
      items.find((i) => i.action === 'browse-dialog')
    );
    vsc.showOpenDialog.mockResolvedValueOnce([{ fsPath: externalCsv }]);
    const browsed = await selectWorkspaceDatasetInteractive(ws);
    expect(browsed).toBe(externalCsv);

    // 4. Quick Actions menu dispatches selected command
    vsc.showQuickPick.mockImplementationOnce(async (items: Array<{ command: string }>) => items[0]);
    await showQuickActionsMenu(ws, false);
    expect(vsc.executeCommand).toHaveBeenCalledWith('runforge.trainStandard');
  });

  it('drives compareRunsInteractive across <2 runs guard and 2-run markdown editor preview', async () => {
    const ws = makeTempWorkspace();
    vsc.state.workspaceFolders = [{ uri: { fsPath: ws } }];
    const mkRun = (id: string, acc: number) => {
      const absDir = path.join(ws, WORKSPACE_PATHS.RUNS_DIR, id);
      fs.mkdirSync(absDir, { recursive: true });
      const meta: RunMetadata = {
        run_id: id,
        runforge_version: '1.3.0',
        schema_version: 'run.v0.3.6',
        created_at: '2027-01-02T12:00:00Z',
        dataset: { path: path.join(ws, 'iris.csv'), fingerprint_sha256: 'f'.repeat(64) },
        label_column: 'label',
        model_family: 'logistic_regression',
        num_samples: 100,
        num_features: 4,
        dropped_rows_missing_values: 0,
        metrics: { accuracy: acc, num_samples: 100, num_features: 4 },
        metrics_v1: {
          schema_version: 'metrics.v1',
          metrics_profile: 'classification.base.v1',
          artifact_path: ARTIFACT_FILENAMES.METRICS_V1_JSON,
        },
        artifacts: { model_pkl: 'artifacts/model.pkl' },
      };
      fs.writeFileSync(path.join(absDir, ARTIFACT_FILENAMES.RUN_JSON), JSON.stringify(meta), 'utf-8');
      return {
        run_id: id,
        created_at: meta.created_at,
        name: id,
        preset_id: 'std-train' as const,
        status: 'succeeded' as const,
        summary: { duration_ms: 90, final_metrics: { accuracy: acc }, device: 'cpu' as const },
        run_dir: `.ml/runs/${id}`,
        dataset_fingerprint_sha256: 'f'.repeat(64),
        label_column: 'label',
        model_pkl: `.ml/runs/${id}/artifacts/model.pkl`,
      };
    };

    const e1 = mkRun('20270102-120000-r1-1111', 0.85);
    fs.mkdirSync(path.join(ws, WORKSPACE_PATHS.OUTPUTS_DIR), { recursive: true });
    fs.writeFileSync(
      path.join(ws, WORKSPACE_PATHS.INDEX_FILE),
      JSON.stringify({ schema_version: '1.0.0', runs: [e1] }),
      'utf-8'
    );

    // <2 runs => friendly info message
    await compareRunsInteractive();
    expect(vsc.showInformationMessage).toHaveBeenCalledTimes(1);

    // Add 2nd run => opens Markdown comparison preview
    const e2 = mkRun('20270102-120500-r2-2222', 0.92);
    fs.writeFileSync(
      path.join(ws, WORKSPACE_PATHS.INDEX_FILE),
      JSON.stringify({ schema_version: '1.0.0', runs: [e1, e2] }),
      'utf-8'
    );

    vsc.showQuickPick
      .mockImplementationOnce(async (items: unknown[]) => items[0])
      .mockImplementationOnce(async (items: unknown[]) => items[0]);

    await compareRunsInteractive();
    expect(vsc.openTextDocument).toHaveBeenCalledTimes(1);
    expect((vsc.openTextDocument.mock.calls[0][0] as { content: string }).content).toContain(
      '# Run Comparison:'
    );
    expect(vsc.showTextDocument).toHaveBeenCalledTimes(1);
  });
});
