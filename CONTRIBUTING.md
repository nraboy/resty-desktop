# Contributing

Thanks for wanting to help.

## Before you start

- **Open an issue before building a feature**, so we can agree on it first. Small bug fixes can go
  straight to a pull request.
- **One change per pull request.** Smaller ones get reviewed properly.

## Using AI tools

That's fine. You are still the author: understand the code, run it, and be ready to explain it.
Point your agent at [AGENTS.md](AGENTS.md).

## Tests

```bash
npm install
npm run typecheck
npm run lint:all
npm run test:vite
npm run test:rust
```

Some tests run against a real restic (0.17 or newer) using throwaway repositories in your temp
directory. CI runs them on the oldest supported and the latest release. `npm run test:all` includes
them, so it fails without restic installed. To run them yourself:

```bash
npm run test:restic
bash tests/purge/verify.sh
```

`RESTIC=/path/to/restic` picks a binary for the `restic_live` tests and `verify.sh`; `live_purge`
uses the `restic` on your `PATH`.

If your change alters an existing test, say why in the pull request. CI flags those changes.
