/**
 * Workspace CSV Dataset Discovery & Picker (`v1.3.0`)
 *
 * Follows `docs/CONTRACTS.md`:
 * - Rule 1 & Rule 3: imports `DiscoveredDataset` and `WORKSPACE_PATHS` from `../types.js` (zero shadow types).
 * - Pattern #16: exports pure/filesystem library functions (`parseCsvHeaderLine`, `inspectCsvHeaderPreview`,
 *   `discoverWorkspaceCsvFiles`, `formatDatasetQuickPickDetail`) separate from the thin VS Code QuickPick UI wrapper.
 * - Pattern #17: uses `path.join` for filesystem I/O and `path.posix.join` for all user-rendered relative paths.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { WORKSPACE_PATHS, type DiscoveredDataset } from '../types.js';

/** Directories skipped during workspace CSV discovery. */
const IGNORED_DIRECTORIES = new Set<string>([
  WORKSPACE_PATHS.ML_ROOT,
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  'dist',
  'out',
  'site',
  '.vscode-test',
  'coverage',
]);

/** Maximum bytes read from the top of a CSV file to preview its header line. */
const HEADER_PREVIEW_MAX_BYTES = 4096;

/**
 * Parse the first header row of a CSV file, handling UTF-8 BOM and simple double-quoted column names.
 */
export function parseCsvHeaderLine(rawFirstLine: string): string[] {
  const cleaned = rawFirstLine.replace(/^\uFEFF/, '').replace(/\r$/, '').trim();
  if (!cleaned) {
    return [];
  }

  const columns: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === '"') {
      if (inQuotes && cleaned[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      columns.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  columns.push(current.trim());

  return columns.filter((col) => col.length > 0);
}

/**
 * Read up to `HEADER_PREVIEW_MAX_BYTES` from `filePath` and extract CSV header columns.
 * Never loads large multi-megabyte datasets into memory.
 */
export async function inspectCsvHeaderPreview(
  filePath: string
): Promise<{ columns: string[]; has_label_column: boolean }> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(filePath, 'r');
    const buffer = Buffer.alloc(HEADER_PREVIEW_MAX_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, HEADER_PREVIEW_MAX_BYTES, 0);
    if (bytesRead <= 0) {
      return { columns: [], has_label_column: false };
    }
    const text = buffer.subarray(0, bytesRead).toString('utf-8');
    const newlineIdx = text.indexOf('\n');
    const firstLine = newlineIdx >= 0 ? text.slice(0, newlineIdx) : text;
    const columns = parseCsvHeaderLine(firstLine);
    return {
      columns,
      has_label_column: columns.includes('label'),
    };
  } catch {
    return { columns: [], has_label_column: false };
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Format a compact human-readable file size (`B`, `KB`, `MB`).
 */
export function formatDatasetSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Format deterministic QuickPick detail copy for a discovered dataset.
 */
export function formatDatasetQuickPickDetail(dataset: DiscoveredDataset): string {
  const sizePart = formatDatasetSize(dataset.size_bytes);
  const colCount = dataset.columns.length;
  const colPart = colCount > 0 ? `${colCount} column${colCount === 1 ? '' : 's'}` : 'empty header';
  const labelPart = dataset.has_label_column
    ? '✓ "label" column present'
    : '⚠ no "label" column in header';
  return `${sizePart} | ${colPart} | ${labelPart}`;
}

/**
 * Discover `.csv` datasets inside `workspaceRoot` up to `maxDepth`, skipping ignored build/cache/run directories.
 * Results are deterministically sorted by `relative_path` (POSIX forward slashes).
 */
export async function discoverWorkspaceCsvFiles(
  workspaceRoot: string,
  maxDepth: number = 4,
  maxResults: number = 100
): Promise<DiscoveredDataset[]> {
  const discovered: DiscoveredDataset[] = [];

  async function walk(absDir: string, posixRelDir: string, depth: number): Promise<void> {
    if (depth > maxDepth || discovered.length >= maxResults) {
      return;
    }

    let entries;
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    // Sort entries alphabetically for deterministic traversal order across OS filesystems
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (discovered.length >= maxResults) {
        return;
      }

      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORIES.has(entry.name)) {
          continue;
        }
        const nextAbs = path.join(absDir, entry.name);
        const nextPosix = posixRelDir ? path.posix.join(posixRelDir, entry.name) : entry.name;
        await walk(nextAbs, nextPosix, depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.csv')) {
        const absFile = path.join(absDir, entry.name);
        const relFile = posixRelDir ? path.posix.join(posixRelDir, entry.name) : entry.name;
        try {
          const stat = await fs.stat(absFile);
          const preview = await inspectCsvHeaderPreview(absFile);
          discovered.push({
            absolute_path: absFile,
            relative_path: relFile,
            size_bytes: stat.size,
            columns: preview.columns,
            has_label_column: preview.has_label_column,
          });
        } catch {
          // Skip transient unreadable files
        }
      }
    }
  }

  await walk(workspaceRoot, '', 0);
  discovered.sort((a, b) => a.relative_path.localeCompare(b.relative_path));
  return discovered;
}
