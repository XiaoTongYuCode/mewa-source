# Packaging a Mewa source release

Create the source archive from a commit that passed [CI](../.github/workflows/ci.yml) on the public repository. From the repository root, run the following command.

```sh
git archive --format=zip --prefix=mewa-source/ -o ../mewa-source.zip HEAD
```

The archive contains the tracked tree at that commit, including the [project license](../LICENSE) and [third-party notices](assets.md). Review the archive contents and scan the extracted files for credentials before distributing it. For the local build and test commands, see [Contributing](../CONTRIBUTING.md).
