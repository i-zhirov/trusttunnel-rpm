# TrustTunnel RPM contributor guide

This repository builds and publishes the signed TrustTunnel RPM repository. See [README.md](README.md) for user installation instructions.

## Local validation commands

Run the unit and contract tests on a host without Docker:

```sh
npm test
node --test scripts/packages.test.js
```

Build the test image and the tools image:

```sh
docker build --target test -t trusttunnel-rpm-test .
docker build --target tools -t trusttunnel-rpm-tools .
```

Run the end-to-end integration test with Docker and network access:

```sh
bash scripts/test-integration.sh
```

## Test layout

The test suite has three layers:

- unit tests for packages, package building, releases, and site assembly;
- contract tests for the documentation and the GitHub workflows;
- integration tests that build the test and tools images and install both packages on AlmaLinux and Fedora images.

## Signing key

The repository signing key is a new dedicated RSA 4096-bit OpenPGP version 4 sign-only key without passphrase. The private key exists only in the GitHub Actions secret RPM_REPO_GPG_PRIVATE_KEY. Each publish run imports it into a temporary keyring. The public key is served as `keys/trusttunnel.asc` and the landing page shows its fingerprint.

Generate the key with:

```sh
gpg --batch --pinentry-mode loopback --passphrase "" --quick-generate-key "TrustTunnel RPM Repository Signing Key" rsa4096 sign never
```

Export the armored private key and store the armored secret only in the GitHub Actions secret `RPM_REPO_GPG_PRIVATE_KEY`. Do not commit the private key or store it anywhere else.

### Key rotation

Key rotation is manual: automated rotation is out of scope. Use this procedure:

1. Generate a new key with the command above and export its armored private key.
2. Replace the secret `RPM_REPO_GPG_PRIVATE_KEY` with the new key material.
3. Delete old GitHub Release assets and releases and clear old `assets.json` entries so no old-key `.rpm` files remain in retention. Alternatively, start from an empty store.
4. Run the publish workflow with `force` set to true.
5. Every retained `.rpm` verifies with the new key before deploy.
6. Announce that users must download and `rpm --import` the new key again.

## Upstream verification

Each release tarball contains a detached `.sig` file. The builder verifies the extracted binary with the committed public key `pgp/upstream-release.asc` and checks the fingerprint `28645AC9776EC4C00BCE2AFC0FE641E7235E2EC6`.

## Packaging revision and publish rules

- To rebuild after a packaging change, bump the revised package's revision field in scripts/packages.js.
- Run `npm test`.
- Commit and push to `master` before you run the publish workflow.
- Release assets are never overwritten: the conflict preflight fails when an asset name exists with a different SHA-256.
- `--publish` is CI-only. The `--publish` flag is rejected with `--package` and requires `--sign`.
- RPM has no purge while Debian has purge. RPM erase keeps the `trusttunnel` user, group, and `/var/lib/trusttunnel`; remove them manually.

## First publish checklist

`versions.json` and `assets.json` start missing or empty. The first run builds both packages for both architectures and creates the first releases.

1. Create the GitHub repository `i-zhirov/trusttunnel-rpm` with default branch `master`.
2. Generate the signing key and store it in `RPM_REPO_GPG_PRIVATE_KEY`.
3. Enable GitHub Pages with source GitHub Actions.
4. Allow Actions to push to `master`.
5. Run `publish.yml` manually with `force` set to true.
6. Check `keys/trusttunnel.asc`, `trusttunnel.repo`, `repodata/repomd.xml`, `repodata/repomd.xml.asc`, and both packages in an AlmaLinux 8 and a Fedora 45 container.
7. Announce the repository.

## Organization move checklist

Move the repository to the TrustTunnel organization with these steps:

1. Transfer the repository with GitHub's transfer feature. Keep tags, releases, and `.rpm` assets. Do not create a new repository and push the code.
2. Edit `scripts/config.js` (slug and site URL) and the workflow guard line. Update README URLs and run `npm test`.
3. In the new repository, recreate `RPM_REPO_GPG_PRIVATE_KEY` with the same key material to keep trust.
4. Check `Pages settings` (source GitHub Actions) and allow Actions to push to `master`.
5. Run `publish.yml` manually with `force` set to true.
6. Announce the new repository file URL and key URL and note that users replace `trusttunnel.repo` because `baseurl` changes. The key material does not change, so existing users keep trust.
7. After the organization move, no test file edits are required: the docs, workflow, and config tests derive expected values from `repoSlug` and the unchanged constants in `scripts/config.js`.
