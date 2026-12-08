# Contributing to RunForge VS Code

Thank you for helping keep RunForge deterministic, contract-driven, and reliable.

## Prerequisites

- **Node.js** 22+ and `npm`
- **Python** 3.11+ and [`uv`](https://docs.astral.sh/uv/) (for locked Python runner dependencies)
- **VS Code** 1.85+ (for local Extension Host smoke runs)

## Setup

```bash
npm ci
uv sync --frozen
```

## Verification

Before opening a pull request, run the full verification suite:

```bash
npm test              # Vitest unit, property-based fuzz, and boundary tests
npm run lint          # ESLint across src/ (must pass with zero warnings)
npx tsc --noEmit      # Strict TypeScript type check
npm run compile       # Production esbuild bundle
npm run verify        # Full test + lint + compile + VSIX package check
```

To run the Python runner tests directly:

```bash
uv run pytest
```

## Architectural Contracts & Pull Requests

RunForge enforces frozen cross-domain contracts between TypeScript, Python (`python/ml_runner/`), and observability surfaces:

- Read [`docs/CONTRACTS.md`](docs/CONTRACTS.md) before modifying cross-domain shapes or paths.
- Do not modify frozen contracts ([`CONTRACT.md`](CONTRACT.md), [`CONTRACT-PHASE-3.md`](CONTRACT-PHASE-3.md), [`CONTRACT-PHASE-4.md`](CONTRACT-PHASE-4.md)) without a formal contract amendment.
- Keep pull requests focused, add regression or property-based tests for bug fixes, and verify all CI checks pass.

## Security

Please report security issues privately via [GitHub Security Advisories](https://github.com/mcp-tool-shop-org/runforge-vscode/security/advisories/new) or see [`SECURITY.md`](SECURITY.md).
