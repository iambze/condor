# Fork workflow

Our changes on top of `hummingbot/condor`, kept so that an upstream update never costs us anything.

## Branches

| Branch | Role |
|---|---|
| `main` | Exact mirror of `origin/main`. Never commit here. |
| `stack/01…07-*` | Our patches, ordered in `fork/STACK`. Each sits on the previous one. `01` is closest to upstream, `07` is local-only (never proposed). |
| `ops/fork-tooling` | This directory. |
| `deploy/local` | `stack/07` + `ops/fork-tooling`. What runs on the host. **Rebuilt by the script, never edited by hand.** |
| `snapshot/*` (tags) | Restore points taken before each sync. |

Rule: a change goes into the stack branch it belongs to (commit there, then rebuild), not onto `deploy/local`.
Quick fix on `deploy/local` is fine, but cherry-pick it into the right `stack/*` branch right after, or the next rebuild drops it.

## Updating to a newer Hummingbot

```
fork/sync-upstream.sh                 # check: rebase in a scratch worktree + pytest/tsc/vitest, changes nothing
fork/sync-upstream.sh --apply         # move stack/*, rebuild deploy/local (then restart Condor)
fork/sync-upstream.sh --apply --push  # …and push to the fork (never origin)
```

- A conflict stops the run before anything is touched. Resolve it once by hand in the scratch worktree (`../condor-sync`);
  `git rerere` records the fix and replays it on the next run.
- Undo: `git branch -f deploy/local snapshot/pre-sync-<stamp>`.
- Last full check: 8869 pytest + 2911 vitest green on the whole stack.

## Proposing something upstream

Branches are stacked and share files, so a PR is cut from a stack branch: a new branch from `origin/main`, then the
commits of the stack slice(s) needed (`git log stack/N-1..stack/N`). `stack/02-trading-views` is one block of 32 commits
and will have to be split into successive slices at that point.
