# Instructions for AI coding agents

Read [CLAUDE.md](CLAUDE.md) first. It applies to every agent, not only Claude. It indexes the
detailed docs in `docs/`, and it lists the decisions that are settled.

The most damaging bug this app can have is deleting a backup the user wanted to keep.

## Rules

1. **Read before you change.** Open the `docs/*.md` file for the area you are touching.
2. **Check "Settled decisions"** in CLAUDE.md before "fixing" something that looks wrong.
3. **Bug fix: write a failing test first**, then make it pass.
4. **Never edit, delete, weaken or `#[ignore]` an existing test to make your change pass.** If you
   think a test is wrong, stop and explain why to the person you are working for.
5. **Stay on the task.** No unrelated refactors, renames or formatting. No new dependency unless
   an issue agreed to it.
6. **Changes to what restic is asked to do** (backup, forget, retention, prune, purge, copy) need a
   test against a real restic in `src-tauri/src/restic_live.rs`, not only an argument-list test.
7. **Run the checks, then report what you ran and what you did not:**

   ```bash
   npm run typecheck && npm run lint:all && npm run test:vite && npm run test:rust
   # if restic is installed:
   npm run test:restic
   ```

   Don't say something works if you have not run it.
