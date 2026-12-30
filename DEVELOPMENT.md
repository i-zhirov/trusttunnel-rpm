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

`versions.json` and `assets.json` start missing or empty. The first run builds both packages for both architectures and creates the first releases. Before you start, confirm that `npm test` and `bash scripts/test-integration.sh` pass on `master`. Perform these steps in order.

### 1. Create the repository

Create the GitHub repository `i-zhirov/trusttunnel-rpm` with default branch `master`. The repository must be public for GitHub Pages on a free plan. The workflow guard requires this exact slug and the `master` branch. Push the repository commits, including the workflow files, to `master` before you run the workflow.

### 2. Generate the signing key and store the secret

Run these commands in a temporary `GNUPGHOME`:

```sh
export GNUPGHOME="$(mktemp -d)"
chmod 700 "$GNUPGHOME"
gpg --batch --pinentry-mode loopback --passphrase "" --quick-generate-key "TrustTunnel RPM Repository Signing Key" rsa4096 sign never
fingerprint="$(gpg --batch --with-colons --list-secret-keys | awk -F: '/^fpr:/ {print $10; exit}')"
gpg --batch --pinentry-mode loopback --passphrase "" --armor --export-secret-keys "$fingerprint" > trusttunnel-rpm-signing-key.asc
gpg --batch --export --armor "$fingerprint" > trusttunnel-rpm-signing-key.pub.asc
printf 'Fingerprint: %s\n' "$fingerprint"
```

Store the armored private key, including the BEGIN and END lines, in the repository secret `RPM_REPO_GPG_PRIVATE_KEY`. Use Settings > Secrets and variables > Actions > New repository secret, or authenticate the GitHub CLI with `gh auth login` and run:

```sh
gh secret set RPM_REPO_GPG_PRIVATE_KEY --repo i-zhirov/trusttunnel-rpm < trusttunnel-rpm-signing-key.asc
```

Then remove the private key file and the temporary keyring:

```sh
rm trusttunnel-rpm-signing-key.asc
gpgconf --kill all
rm -rf "$GNUPGHOME"
unset GNUPGHOME
```

Keep `trusttunnel-rpm-signing-key.pub.asc` and the printed fingerprint for verification. Never commit the private key.

### 3. Enable Pages and workflow permissions

1. Enable GitHub Pages with source GitHub Actions. In repository settings, use Settings > Pages > Build and deployment > Source: GitHub Actions.
2. Allow Actions to push to `master`. In repository settings, use Settings > Actions > General > Workflow permissions > Read and write permissions. If branch protection or a ruleset protects `master`, allow `github-actions[bot]` to push to `master`.

### 4. Run the publish workflow manually

Run `publish.yml` manually with `force` set to true on the `master` branch:

```sh
gh workflow run publish.yml --repo i-zhirov/trusttunnel-rpm --ref master -f force=true
```

Or open Actions > Publish RPM repository > Run workflow, select `master`, set `force` to true, and start the run.

Wait for the run to finish. A successful first publish:

- builds both packages for `x86_64` and `aarch64` and uploads them to the GitHub Releases `trusttunnel-v<version>` and `trusttunnel-client-v<version>`;
- deploys the site to https://i-zhirov.github.io/trusttunnel-rpm/;
- commits `versions.json` and `assets.json` to `master` as `github-actions[bot]` with the message `chore: bump RPM package versions`;
- dispatches the `test.yml` workflow.

Confirm that the publish run and the dispatched test run both pass.

### 5. Verify the site and packages

Check the published files and compare the key fingerprint with the value from step 2:

```sh
curl -fsSL https://i-zhirov.github.io/trusttunnel-rpm/keys/trusttunnel.asc -o trusttunnel-rpm-key.asc
gpg --show-keys --with-colons trusttunnel-rpm-key.asc
curl -fsSI https://i-zhirov.github.io/trusttunnel-rpm/trusttunnel.repo
curl -fsSI https://i-zhirov.github.io/trusttunnel-rpm/repodata/repomd.xml
curl -fsSI https://i-zhirov.github.io/trusttunnel-rpm/repodata/repomd.xml.asc
```

The landing page at https://i-zhirov.github.io/trusttunnel-rpm/ must show the same fingerprint. `repodata/repomd.xml` and `repodata/repomd.xml.asc` must both return HTTP 200.

Install both packages from the published repository in a clean AlmaLinux 8 container and a clean Fedora 45 container:

```sh
for image in almalinux:8 fedora:45; do
  docker run --rm --platform linux/amd64 "$image" bash -euo pipefail -c '
    curl -fsSL https://i-zhirov.github.io/trusttunnel-rpm/keys/trusttunnel.asc -o /etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel
    curl -fsSL https://i-zhirov.github.io/trusttunnel-rpm/trusttunnel.repo -o /etc/yum.repos.d/trusttunnel.repo
    rpm --import /etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel
    dnf makecache
    dnf install -y trusttunnel-client trusttunnel
    trusttunnel_endpoint --version
    trusttunnel_client --version
  '
done
```

On an arm64 host, keep `--platform linux/amd64` so the amd64 packages install in the amd64 guest. Docker must have amd64 emulation available. On an amd64 host the flag is a no-op.

### 6. Announce the repository

Announce the repository. Include the landing page URL, install commands, and the repository key fingerprint. Keep the fingerprint from step 2 for users who verify the key out of band.

## Organization move checklist

Move the repository to the TrustTunnel organization with these steps:

1. Transfer the repository with GitHub's transfer feature. Keep tags, releases, and `.rpm` assets. Do not create a new repository and push the code.
2. Edit `scripts/config.js` (slug and site URL) and the workflow guard line. Update README URLs and run `npm test`.
3. In the new repository, recreate `RPM_REPO_GPG_PRIVATE_KEY` with the same key material to keep trust.
4. Check `Pages settings` (source GitHub Actions) and allow Actions to push to `master`.
5. Run `publish.yml` manually with `force` set to true.
6. Announce the new repository file URL and key URL and note that users replace `trusttunnel.repo` because `baseurl` changes. The key material does not change, so existing users keep trust.
7. After the organization move, no test file edits are required: the docs, workflow, and config tests derive expected values from `repoSlug` and the unchanged constants in `scripts/config.js`.
