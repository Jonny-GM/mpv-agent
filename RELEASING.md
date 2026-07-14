# Releasing mpv-agent

This checklist is for maintainers preparing the first public release and later versions.

## Preserve private history

Before replacing or rewriting repository history, create a private bundle outside the public checkout:

```sh
git bundle create ../mpv-agent-private-history.bundle --all
git bundle verify ../mpv-agent-private-history.bundle
```

Store the bundle and its SHA-256 checksum in private backup storage. Never add it to the public repository.

The safest first-public-release history reset is a new clean repository or orphan root containing only the reviewed release tree. Keep the private bundle as the recovery and provenance record. Review every ref before pushing; old remote branches and tags can reintroduce purged objects.

## Prepare the release

1. Set `package.json` to the release version.
2. Set the default ref in `install.sh` and `install.ps1` to the release tag.
3. Set the README installer URLs to the release tag.
4. Remove the pre-release notice from the README.
5. Confirm configuration defaults, installed files, and protocol schemas match the specifications.
6. Run all deterministic and real-mpv checks.
7. Run each authenticated provider smoke test against the supported current CLI.

## Validate

```sh
node scripts/run-tests.js
node scripts/mpv-smoke.js
node scripts/mpv-smoke.js --ask-access
node scripts/provider-smoke.js codex
node scripts/provider-smoke.js claude
node scripts/provider-smoke.js opencode
```

Run installation twice on Windows, Linux, and macOS, then run `doctor`. Confirm that update preserves configuration and that uninstall instructions remove every installer-owned file.

## Publish

1. Commit the reviewed release tree.
2. Create the signed tag `v<version>`.
3. Push the clean default branch and release tag.
4. Create the GitHub release from that tag.
5. Verify both inspection-first installers from a new environment.
6. Archive the final private pre-public history bundle separately.

Do not delete or rewrite the current repository history until the private bundle has been restored successfully in a separate directory at least once.
