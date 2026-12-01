# Contributing to Mewa

For setup, use the [English](README.md#run-locally) or [Chinese](README.zh-CN.md#本地运行) quick start. Use the Node.js major in [.nvmrc](.nvmrc) and install npm dependencies from the [lockfile](package-lock.json).

## Work on a change

Start from `main` and create a topic branch. Follow the surrounding TypeScript conventions and [.editorconfig](.editorconfig). Keep behavior changes and unrelated formatting in separate diffs. Explain how to reproduce a bug with fictional data. For UI changes, include the affected viewport, language and theme.

```sh
npm ci
npm run check:docs
npm test
npm run build
```

The build runs strict TypeScript checks before bundling. To include database and cache integration cases in the test suite, point `MEWA_TEST_DATABASE_URL` and `MEWA_TEST_REDIS_URL` at disposable local instances. Some tests also require `redis-server` or an installed Chromium. The [CI workflow](.github/workflows/ci.yml) gives the exact commands for the Linux, browser and container checks.

## Documentation and artwork

Update both READMEs when changing the quick start or a public feature. Generate product previews with the [offline screenshot fixture](scripts/welcome-snapshot/README.md). For new assets, record the source and redistribution terms in [the asset guide](docs/assets.md). Include test data and screenshots made for publication. Use [private reporting](SECURITY.md) for security issues.

Maintainers preparing a public source distribution can follow the [release procedure](docs/public-release.md).
