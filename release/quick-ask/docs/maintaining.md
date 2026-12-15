# Maintainer workflow

Quick Ask is maintained in Scholar Workbench. The standalone repository is a generated distribution: its feature source, settings UI, translations, styles, release metadata, documentation and workflows are synchronized from an upstream commit. Reviewed contributions merged here are imported upstream before the next synchronization.

## Release lines

Upstream `main` is the stable source line and exports to downstream `main`. Each active upstream `next/<line>` branch exports to its corresponding downstream preview branch. Land shared fixes on the stable source line first, then integrate them into the preview line while keeping each line's version metadata. Develop features upstream.

Quick Ask 1.1 reads and writes schema 1/2 sessions in their original format. The first successful withdrawal or switch of the saved role or model upgrades that session to schema 3/4. Quick Ask 1.0.x cannot open sessions in the upgraded format. Keep backups of sessions you may need to reopen in 1.0.x.

## Update and synchronize

In the main Scholar Workbench checkout, update the feature and release notes. To update all version files together:

```sh
npm run version:quick-ask -- 1.1.1
```

This updates the independent manifest, package metadata, lockfile and version compatibility map, preserving older entries. Add that version's notes to `release/quick-ask/CHANGELOG.md`, test and commit upstream. Do not bump the downstream package directly or reuse a published version.

In the independent checkout:

```sh
npm run sync -- --source /path/to/obsidian-scholar-workbench --ref FULL_COMMIT_SHA
npm ci
npm run build
npm test
npm run check
```

Review, commit and push the synchronized source, metadata and provenance. Generated `main.js`, `styles.css` and `THIRD_PARTY_NOTICES.md` remain ignored local outputs; retain root `manifest.json` as release metadata. Managed-file drift is rejected; removed managed files are removed during synchronization. `upstream.json` records the source SHA and checksums. No application session data is exported by the source synchronizer.

For GitHub-based synchronization, configure `UPSTREAM_REPOSITORY` and read credentials if the upstream is private. Run **Pull Quick Ask from upstream** with a full commit SHA; it verifies the generated tree before creating a PR. Until the upstream has a remote repository, use local synchronization. A PR generated with GITHUB_TOKEN may not trigger another workflow, so the sync job performs its own tests.

## Contributions

[CONTRIBUTING.md](../CONTRIBUTING.md) is the contributor guide. Pull requests target `main`; new features start with an agreed issue. The repository allows squash merges only, so one pull request is one commit on `main`. Verification on pull requests runs build, tests (portable suites are discovered when they run) and consistency checks; source provenance is checked only when a release is prepared.

1. Before reviewing, synchronize `main` with the latest upstream commit if it is behind, and ask the contributor to rebase when the pull request conflicts.
2. For changes to shared runtime, build or release code, test upstream before merging here:

   ```sh
   npm run import:quick-ask -- --pr 12 --preview
   ```

   This applies the open pull request's net change on a local branch `contrib/pr-12-preview` for upstream tests. Delete the branch afterwards.
3. Review and squash-merge the pull request here. Push small fixes to the contributor's branch when needed.
4. In the Scholar Workbench checkout, import the merged change:

   ```sh
   npm run import:quick-ask -- --pr 12
   ```

   This maps the downstream paths to their upstream sources, applies the change on a new local branch `contrib/pr-12`, and commits it with the contributor as author, other authors as `Co-authored-by`, and a `Quick-Ask-Downstream` trailer naming the downstream commit. It pushes nothing. It refuses merge commits and rebased pull requests, generated files, root/mirror copies that differ, and files that would not export back to the paths the pull request changed. Use `--commit <sha>` for a single commit merged without a pull request. If the change conflicts with upstream, resolve and stage the conflicts, then run `npm run import:quick-ask -- --continue`; it checks the export again before committing. `--abort` restores the previous branch.
5. Run the full upstream tests, review, and merge the branch upstream. Review fixes may be added on the branch.
6. Synchronize. A downstream file passes when it matches the incoming version or when every downstream commit that changed it is named by an imported commit. Any other change, and any file under `src/`, `tests/`, `scripts/` or `release/quick-ask/` that no export lists, stops the sync and is listed. Import it first. Pass `--force` only after checking each listed file; it overwrites them and removes unlisted ones.

At first, finish importing and synchronizing one pull request before merging the next one that touches the same code. Until a release is prepared, `main` may differ from `upstream.json` after a merged contribution. Releases refuse changed and unlisted source files, so synchronize before preparing one. The sync counts changes from the last commit whose files all match its `upstream.json`, so a commit that edits `upstream.json` cannot hide earlier unimported changes.

## Preview releases

Use tags such as `1.1.0-beta.1`, `1.1.0-beta.2`, then `1.1.0-rc.1` before the stable `1.1.0`. The [Obsidian manifest](https://docs.obsidian.md/Reference/Manifest) keeps numeric version `1.1.0`; Git tags and GitHub's pre-release flag distinguish candidates.

Prepare preview metadata on the corresponding upstream `next/<line>` branch and synchronize it to the downstream preview branch. Keep downstream `main` at the published stable manifest version until the next numeric release and its installation assets are ready. The community installer matches that version to the release tag.

Dispatch **Prepare Quick Ask release** on that preview branch with `release_tag=1.1.0-beta.1` and `prerelease=true`. The workflow validates/builds/tests/attests the exact snapshot, then prepares a draft with the pre-release flag and `latest=false`. After reviewing its three installation assets and checksums, publish that draft while retaining both flags. Published candidates are never overwritten; use the next candidate tag. Local preparation supports `QUICK_ASK_RELEASE_TAG=1.1.0-beta.1 npm run release:draft -- --from <stage> --tag 1.1.0-beta.1 --prerelease` after staging (see below), but still requires the public workflow for attestations.

## Update notice and release notes

Maintain the cumulative history in `release/quick-ask/CHANGELOG.md` with headings like `## 1.1.1 — Title`. The standalone build embeds the whole file. The GitHub release script uses the matching numeric version section. The command and settings button open the full history offline.

On a minor or major upgrade, Quick Ask shows the important notices for the crossed versions in ascending order, followed by the changelog since the previous tag on that device. To add a notice, append a `major.minor` entry to `UPDATE_NOTICES` in `src/quick-ask/release-notes.js` and its English and Chinese text to `src/quick-ask/i18n.js`. Leave published entries intact. Patch releases need no notice edits.

Stable builds use the manifest version as their tag. For preview builds, set `QUICK_ASK_RELEASE_TAG` to the exact tag (for example `1.1.0-beta.2`) during build and consistency checks; the numeric manifest remains unchanged.

## Render check

Before a release that changes how answers render, compare Quick Ask with Reading view by eye using the [render check](render-check.md) and its [sample](render-check-sample.md).

## Prepare a release

Commit the synchronized source snapshot, then use the **Prepare Quick Ask release** workflow. It copies only the files `upstream.json` records, after verifying their bytes, into a new directory, then installs, builds and tests there, and attests and uploads the installation files built in that directory. No other file in the checkout can reach a release.

To prepare locally, stage outside the checkout and build there:

```sh
npm run release:stage -- ../quick-ask-stage
(cd ../quick-ask-stage && npm ci && npm run build && npm test)
npm run release:check -- --from ../quick-ask-stage
npm run release:draft -- --from ../quick-ask-stage
```

A local draft does not generate a GitHub attestation and is explicitly marked accordingly. `release:check` without `--from` validates the checkout itself: recorded files unchanged and no unrecorded source file.

Private repository runs also create preparation drafts without attestations on ordinary GitHub plans. After making the repository public, rerun the workflow to generate attestations and refresh the same unpublished draft. Published releases are never overwritten by this tool. `upstream.json` and the SHA-256 values embedded in release notes support traceability, but do not replace GitHub's signed artifact attestation.

[Community submission](community-submission.md) keeps the record of the original directory listing (2026-09-13); this document describes the current release workflow.


## Obsidian review recommendations

Release uploads contain only `main.js`, `manifest.json` and `styles.css`. Keep
`LICENSE` and `NOTICE` in the repository and generate `THIRD_PARTY_NOTICES.md` locally;
the builder includes their text in `main.js`. Checksums are included in release
notes instead of a separate `SHA256SUMS` attachment. This preserves notices for
Obsidian installations while avoiding unsupported download files.

For an already published release, do not run the draft-creation workflow to fix
an attachment recommendation. After review, remove only its extra attachments;
keep the existing tag, supported installation files and their attestations.
Vault enumeration and clipboard access are disclosed, user-driven capabilities,
not removed or concealed to bypass behavior detection.
