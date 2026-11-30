# Maintainer workflow

Quick Ask is maintained in Scholar Workbench. The standalone repository is a generated distribution: its feature source, settings UI, translations, styles, release metadata, documentation and workflows are synchronized from an upstream commit.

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

## Preview releases

Use tags such as `1.1.0-beta.1`, `1.1.0-beta.2`, then `1.1.0-rc.1` before the stable `1.1.0`. The [Obsidian manifest](https://docs.obsidian.md/Reference/Manifest) keeps numeric version `1.1.0`; Git tags and GitHub's pre-release flag distinguish candidates.

Prepare preview metadata on the corresponding upstream `next/<line>` branch and synchronize it to the downstream preview branch. Keep downstream `main` at the published stable manifest version until the next numeric release and its installation assets are ready. The community installer matches that version to the release tag.

Dispatch **Prepare Quick Ask release** on that preview branch with `release_tag=1.1.0-beta.1` and `prerelease=true`. The workflow validates/builds/tests/attests the exact snapshot, then prepares a draft with the pre-release flag and `latest=false`. After reviewing its three installation assets and checksums, publish that draft while retaining both flags. Published candidates are never overwritten; use the next candidate tag. Local preparation supports `QUICK_ASK_RELEASE_TAG=1.1.0-beta.1 npm run release:draft -- --tag 1.1.0-beta.1 --prerelease`, but still requires the public workflow for attestations.

## Update notice and release notes

The plugin displays the installed tag's GitHub Release body; maintain detailed notes there, without duplicating them in the plugin. Optional short Markdown notices and the preview invitation are configured in `src/quick-ask/release-notes.js` (`UPDATE_NOTICE`). Stable builds use the manifest version as their tag. For preview builds, set `QUICK_ASK_RELEASE_TAG` to the exact tag (for example `1.1.0-beta.2`) during build and consistency checks; the numeric manifest remains unchanged.

## Prepare a release

Build locally, commit the synchronized source snapshot, then run `npm run release:check`. Use the **Prepare Quick Ask release** workflow to rebuild, test and attest the exact installation files before uploading them to a draft Release. A local `npm run release:draft` is useful for preparation, but it does not generate a GitHub attestation and its draft is explicitly marked accordingly.

Private repository runs also create preparation drafts without attestations on ordinary GitHub plans. After making the repository public, rerun the workflow to generate attestations and refresh the same unpublished draft. Published releases are never overwritten by this tool. `upstream.json` and the SHA-256 values embedded in release notes support traceability, but do not replace GitHub's signed artifact attestation.

See [Community submission](community-submission.md) for the final manual acceptance, public release and directory registration steps.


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
