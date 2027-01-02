import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { resolveRunnerModule } from '../src/runner/runner-module.js';

const spawnCalls: Array<{ command: string; args: string[] }> = [];

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return {
    ...actual,
    spawn: (command: string, args: string[]) => {
      spawnCalls.push({ command, args });
      const proc = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
      };
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      setImmediate(() => {
        proc.stdout.emit(
          'data',
          Buffer.from(
            JSON.stringify({
              dataset_path: 'data.csv',
              fingerprint_sha256: 'abc',
              columns: ['a', 'label'],
              num_rows: 10,
              label_column: 'label',
              num_features_excluding_label: 1,
              label_present: true,
            })
          )
        );
        proc.emit('close', 0);
      });
      return proc;
    },
  };
});

import { inspectDataset } from '../src/observability/inspect-command.js';

beforeEach(() => {
  spawnCalls.length = 0;
});

describe('Wave G20 runforge.mlRunnerModule validation & propagation', () => {
  it('defaults blank or undefined values to ml_runner and accepts dotted identifiers', () => {
    expect(resolveRunnerModule(undefined)).toBe('ml_runner');
    expect(resolveRunnerModule('   ')).toBe('ml_runner');
    expect(resolveRunnerModule('custom_pkg.ml_runner')).toBe('custom_pkg.ml_runner');
  });

  it('rejects flag injection or invalid Python module names', () => {
    expect(() => resolveRunnerModule('-c')).toThrow(/Invalid runforge\.mlRunnerModule/);
    expect(() => resolveRunnerModule('ml_runner; rm -rf /')).toThrow(
      /Invalid runforge\.mlRunnerModule/
    );
    expect(() => resolveRunnerModule('123bad')).toThrow(/Invalid runforge\.mlRunnerModule/);
    expect(() => resolveRunnerModule('pkg..mod')).toThrow(/Invalid runforge\.mlRunnerModule/);
  });

  it('inspectDataset honors a custom mlRunnerModule when supplied', async () => {
    await inspectDataset('python', '/ext/python/ml_runner', 'data.csv', 'label', 'acme.runner');
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].args.slice(0, 3)).toEqual(['-m', 'acme.runner', 'inspect']);
  });
});
