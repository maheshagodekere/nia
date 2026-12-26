# Dev Environment Conventions

- **Separate `git` write commands:** Run `git add` and `git commit` as separate single commands (never chained with `&&`) so host approval prefix rules match cleanly and never time out.
- **Cross-brain scratch files:** Read files under `~/.gemini/antigravity/brain/...` via `read_file`, never shell `ls`/`cat` (blocked by sandbox).
- **Skip no-op re-verification:** When `git merge <base>` prints `Already up to date.` after tests already passed on the current `HEAD`, skip redundant full test/build reruns.
- **Fast local installs:** Set `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` during `npm ci` / `npm install`; install Chromium explicitly only when running `npm run test:e2e` or deploying on Ubuntu.
