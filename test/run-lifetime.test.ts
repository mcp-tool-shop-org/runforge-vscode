import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import type { RunnerCallbacks } from '../src/runner/python-runner.js';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  write: vi.fn(),
  request: vi.fn(),
  marker: vi.fn(),
  access: vi.fn(),
  check: vi.fn(),
  report: vi.fn(),
  device: 'cpu',
}));

vi.mock('vscode', () => ({
  workspace: { isTrusted: true, getConfiguration: () => ({ get: (_: string, d: unknown) => d }) },
  window: {
    createOutputChannel: () => ({ show: vi.fn(), appendLine: vi.fn(), clear: vi.fn() }),
    showInformationMessage: vi.fn(), showErrorMessage: vi.fn(), showWarningMessage: vi.fn(),
  },
  commands: { executeCommand: vi.fn() },
}));
vi.mock('node:fs/promises', () => ({ access: mocks.access }));
vi.mock('../src/status-bar.js', () => ({
  RunForgeStatusBar: class { attachToRun() {} markFinished() {} markEnded() {} },
}));
vi.mock('../src/runner/python-runner.js', () => ({ checkPython: mocks.check, spawnRunner: mocks.spawn }));
vi.mock('../src/runner/gpu-probe.js', () => ({
  detectGpu: async () => ({ status: 'mock', free_vram: 0 }),
  selectDevice: () => ({ device: mocks.device, reason: 'mock' }),
  getCpuFallbackMessage: () => 'mock', formatBytes: () => '0',
}));
vi.mock('../src/presets/registry.js', () => ({
  getPreset: (id: string) => ({ id, name: id, defaults: { device: mocks.device } }),
}));
vi.mock('../src/workspace/run-folder.js', () => ({
  generateRunId: () => 'r', createRunFolder: async () => '/fake/r',
  writeRequest: mocks.request, appendLog: vi.fn(), readMetrics: async () => ({}), writeResult: mocks.write,
}));
vi.mock('../src/workspace/index-manager.js', () => ({ createTimestamp: () => 'today' }));
vi.mock('../src/observability/cancelled-marker-reader.js', () => ({ readCancelledMarker: mocks.marker }));

import * as manager from '../src/runner/run-manager.js';

function launch() {
  const proc = { exitCode: null, signalCode: null, kill: vi.fn(), on: vi.fn() };
  const dispose = vi.fn();
  let fire!: () => void;
  const token = {
    isCancellationRequested: false,
    onCancellationRequested: (fn: () => void) => { fire = fn; return { dispose }; },
  };
  let started!: (callbacks: RunnerCallbacks) => void;
  const ready = new Promise<RunnerCallbacks>(resolve => { started = resolve; });
  mocks.spawn.mockImplementationOnce((_python, _module, _options, callbacks) => {
    started(callbacks);
    return proc;
  });
  const settled = vi.fn();
  const done = manager.executeRun('/fake', 'std-train', 'demo', 1, undefined, token, {
    report: mocks.report,
  }).then(settled);
  return { proc, dispose, done, settled, ready, cancel: () => fire() };
}

const exit = (code = 1) => ({
  run_id: 'r', status: code ? 'failed' as const : 'succeeded' as const, duration_ms: 1, exit_code: code,
});
const event = (name: string, extra: object) =>
  JSON.stringify({ timestamp: '2026-01-01T00:00:00Z', run_id: 'r', event: name, ...extra });

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  mocks.check.mockResolvedValue({ available: true, version: 'fake' });
  mocks.marker.mockResolvedValue(null);
  mocks.device = 'cpu';
  manager.setExtensionPath('/fake');
});
afterEach(() => { vi.useRealTimers(); });

describe('training progress lifetime', () => {
  it('stays open for progress and result writing, then ignores duplicate exit and late input', async () => {
    let release!: () => void;
    mocks.write.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
    const run = launch();
    const cb = await run.ready;
    cb.onStderr(event('train_progress', { epoch: 1, total_epochs: 3 }));
    await vi.advanceTimersByTimeAsync(0);
    const early = run.settled.mock.calls.length;
    cb.onExit(exit());
    cb.onExit(exit());
    await vi.advanceTimersByTimeAsync(0);
    const writing = run.settled.mock.calls.length;
    release();
    await run.done;
    expect([early, writing]).toEqual([0, 0]);
    expect(run.settled).toHaveBeenCalledOnce();
    expect(mocks.report).toHaveBeenCalledWith({ message: 'Epoch 1/3' });
    expect(mocks.write).toHaveBeenCalledOnce();
    expect(run.dispose).toHaveBeenCalledOnce();
    const next = launch();
    const current = await next.ready;
    run.cancel();
    cb.onExit(exit());
    cb.onStderr(event('train_progress', { epoch: 2, total_epochs: 3 }));
    expect(mocks.report).toHaveBeenCalledOnce();
    expect(next.proc.kill).not.toHaveBeenCalled();
    expect(manager.isRunning()).toBe(true);
    current.onExit(exit());
    await next.done;
  });

  it.each(['marker', 'event', 'completed'])('classifies command cancellation by %s', async source => {
    const run = launch();
    const cb = await run.ready;
    manager.requestRunCancellation();
    run.cancel();
    if (source === 'marker') mocks.marker.mockResolvedValue({});
    if (source === 'event') cb.onStderr(event('run_cancelled', { step: 'training', graceful: true }));
    if (source === 'completed') cb.onStderr(event('artifacts_written', { artifact_count: 1, run_dir: 'r' }));
    cb.onExit(exit(source === 'completed' ? 0 : 1));
    await run.done;
    await vi.advanceTimersByTimeAsync(6000);
    expect(run.proc.kill.mock.calls).toEqual([['SIGTERM']]);
    const result = mocks.write.mock.calls[0][1];
    if (source === 'completed') expect(result.status).toBe('succeeded');
    else expect(result.error).toContain('Cancelled (graceful)');
  });

  it('escalates once at five seconds and releases the listener even without a close event', async () => {
    const run = launch();
    const cb = await run.ready;
    run.cancel();
    manager.requestRunCancellation();
    await vi.advanceTimersByTimeAsync(4999);
    expect(run.proc.kill.mock.calls).toEqual([['SIGTERM']]);
    await vi.advanceTimersByTimeAsync(1);
    expect(run.proc.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
    cb.onExit(exit());
    await run.done;
    expect(mocks.write.mock.calls[0][1].error).toContain('Cancelled (forced)');
    expect(run.dispose).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not spawn when cancelled during preflight', async () => {
    const token = { isCancellationRequested: false, onCancellationRequested: vi.fn() };
    mocks.check.mockImplementation(async () => {
      token.isCancellationRequested = true;
      return { available: true };
    });
    await manager.executeRun('/fake', 'std-train', 'demo', 1, undefined, token);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(manager.isRunning()).toBe(false);
  });

  it.each(['deactivate', 'oom'])('preserves the two-second %s stop and reason', async cause => {
    mocks.device = 'cuda';
    const run = launch();
    const cb = await run.ready;
    if (cause === 'oom') cb.onStderr('CUDA out of memory');
    else manager.killActiveRun('extension deactivated');
    run.cancel();
    await vi.advanceTimersByTimeAsync(1999);
    expect(run.proc.kill).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(run.proc.kill).toHaveBeenLastCalledWith('SIGKILL');
    cb.onExit(exit());
    await run.done;
    expect(mocks.write.mock.calls[0][1].error).toContain(
      cause === 'oom' ? 'OOM detected' : 'extension deactivated'
    );
    expect(mocks.marker).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cleans up on a process error even if close arrives later', async () => {
    const run = launch();
    const cb = await run.ready;
    run.cancel();
    cb.onExit({ ...exit(-1), error: 'spawn error' });
    await run.done;
    expect(vi.getTimerCount()).toBe(0);
    expect(run.dispose).toHaveBeenCalledOnce();
    cb.onExit(exit());
    expect(mocks.write).toHaveBeenCalledOnce();
  });

  it('records cancellation after a request is written without launching a process', async () => {
    const token = { isCancellationRequested: false, onCancellationRequested: vi.fn() };
    mocks.request.mockImplementationOnce(() => { token.isCancellationRequested = true; });
    await manager.executeRun('/fake', 'std-train', 'demo', 1, undefined, token);
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.write.mock.calls[0][1]).toMatchObject({ status: 'failed', error: 'Cancelled before launch' });
    expect(manager.isRunning()).toBe(false);
  });

  it('settles synchronous spawn failure', async () => {
    mocks.spawn.mockImplementationOnce(() => { throw new Error('spawn failure'); });
    await manager.executeRun('/fake', 'std-train', 'demo');
    expect(mocks.write.mock.calls[0][1].error).toBe('spawn failure');
    expect(manager.isRunning()).toBe(false);
  });
});
