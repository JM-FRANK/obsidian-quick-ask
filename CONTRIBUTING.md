# Contributing to Quick Ask

Thanks for helping. Bug fixes, small improvements, documentation and translations are welcome as pull requests.

## Before you start

- **New features: open an issue first.** Describe the problem you want to solve. Wait until the maintainer agrees on the direction before writing code, so your work is not wasted.
- **Bugs:** a pull request is fine. If the cause is unclear, open an issue with reproduction steps first.
- Target the `main` branch.

## Make a change

Use Node.js 22.12 or later:

```sh
npm ci
npm run build
npm test
npm run check
```

Add or update tests for behavior you change. A new test file goes in `tests/`, is named `quick-ask-*.cjs`, and starts with the line `// quick-ask-suite: portable` so that `npm test` runs it. Keep each pull request to one topic.

Do not edit the generated files `upstream.json` and `.gitignore`. Some files under `release/quick-ask/` mirror a copy at the repository root, such as `README.md` and `docs/`. Edit the root copy only. New source files go in `src/quick-ask/` as `.js` or `.css`.

Start with the [architecture overview](docs/architecture.md). It follows a question through the code and lists the modules and tests for each area. [Session format](docs/session-format.md) and [Context and cache](docs/context-and-cache.md) cover storage and request contents in detail.

The [architecture decision records](https://github.com/JM-FRANK/obsidian-quick-ask/tree/main/docs/adr) explain the design and its trade-offs. Edit published records directly in `docs/adr/`. The index is generated from their titles. Propose new decisions in an issue first.

## How changes are merged

This repository is generated from the maintainer's main project. After review, your pull request is squash-merged here. The maintainer then brings the change into the main project and runs its full test suite. The next synchronization keeps your change, and you stay credited as the author. Changes to shared runtime, build or release code are tested in the main project before they are merged here.

The maintainer may push small fixes to your branch, so please leave **Allow edits by maintainers** enabled.

## License

By contributing, you agree that your contribution is licensed under the Apache License 2.0, the license of this repository.
