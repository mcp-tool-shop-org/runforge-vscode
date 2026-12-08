# runforge-vscode: how it works

Mapped at 2026-12-08 from commit 224d686 by Atlas 1.28.0.

## What this is

10 parts, mostly TypeScript (91 files), Python (47), JavaScript (4), CSS (2) and Astro (1). Work enters through 5 doors; CI and Build and Release each reach 3 parts, and CI is followed because a pull request goes through it. It publishes to the VS Code Marketplace. It deploys a site to GitHub Pages. People install the runforge extension.

## What changed since 2026-12-06 (a1d1584)

- CI's push trigger now also names `pyproject.toml` and `uv.lock`.
- CI now also runs python/ml_runner/ and test/fuzz.test.ts.
- CI now also checks src/.
- And 3 more changes to doors.
- README.md is now read by pyproject.toml.
- python/ml_runner/ is now read by pyproject.toml.
- 7 files added, 1 removed and 18 changed content, across 5 parts.

## What comes in

1. **CI.** On a pull request to main; on a push to main touching 15 paths; or by hand. Runs python/ml_runner/, test/browse-runs.test.ts, test/cancel-state-machine.test.ts and 52 more; builds test/extension-host/; checks src/extension.ts and src/.
2. **Build and Release.** When a tag matching `v*` is pushed; or by hand. Runs test/browse-runs.test.ts, test/cancel-state-machine.test.ts, test/cancelled-marker-reader.test.ts and 51 more; checks src/extension.ts and src/.
3. **Deploy site to GitHub Pages.** On a push to main touching 2 paths; or by hand. Runs site/astro.config.mjs and site/src/.
4. **OpenSSF Scorecard.** On a `branch_protection_rule` event; on a schedule (`13 13 * * 3`), Wednesday at 13:13 UTC; or by hand. Runs no file this map can see.
5. **runforge** (the extension people install from the VS Code Marketplace). Loads src/extension.ts.

## What happens through CI

1. The workflow runs python/ml_runner/ in python and 54 files in test; it builds test/extension-host/ in test; it checks src/extension.ts and src/ in src.
2. It uploads coverage to Codecov.

## Who reads the results

CI writes nothing this map can see.

## The other doors

**Build and Release** runs test/browse-runs.test.ts, test/cancel-state-machine.test.ts, test/cancelled-marker-reader.test.ts and 51 more, checks src/extension.ts and src/, reaches python, creates a GitHub release on a tag push, and publishes to the VS Code Marketplace when run by hand.

**Deploy site to GitHub Pages** runs site/astro.config.mjs and site/src/, and deploys the site.

**OpenSSF Scorecard** runs no file this map can see and uploads a SARIF report to code scanning.

**runforge** (the extension people install from the VS Code Marketplace) loads src/extension.ts and reaches python.

## What breaks what

- **eslint-rules** is imported by 1 part (the repository root) and sits on the path of no door.
- **python** is run as a child process by 1 part (src) and sits on the path of 3 doors.
- **src** is imported only from tests, by 1 part (test), and sits on the path of 3 doors.
- **test** is imported by no other part and sits on the path of 2 doors.

## What tends to change together

No two source files changed together often enough to name.

Window: 180 days; a pair counts from 3 shared commits, since 0 source files reach 10 revisions; the floor rises to 10 when 25 do.

## What no test touches

- **eslint-rules** is imported by no test.

## Written but never read

No place this map can see is written, so none goes unread.

## Helpers that look duplicated

No two parts export a helper that looks alike.

## Generated, never hand-edited

Nothing in this repository writes to a tracked place this map can see.

## Hand-authored

People write .github/, docs/, the repository root and site/. The data in assets/ and resources/ is written by no code this map names; 1 write with a path built at run time may land here.

## Where to start

.github/workflows/ci.yml → src/observability/browse-runs-command.ts → src/observability/fs-safe.ts → src/types.ts

Read those in order to follow one pull request end to end.

Beside the path, src/observability/browse-runs-command.ts also calls src/observability/orphan-markers.ts, src/observability/render/run-summary.ts, src/observability/open-summary.ts, src/observability/render/diagnostics-summary.ts and 1 more file.

## What this map cannot see

- 1 write and 7 reads use paths built at run time and are not named here.
- 21 writes and 28 reads go to a path their caller passes, not to this repository.
- 4 commands are built at run time and not followed, 2 of them in tests.
- Statistics confidence is low: fewer than 25 source files reach 10 revisions in the window.

Regenerate with `npx --yes @dogfood-lab/atlas map`.
