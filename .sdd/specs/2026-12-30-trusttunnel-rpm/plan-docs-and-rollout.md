# TrustTunnel RPM Docs And Rollout Implementation Plan

> Execute this plan with the `executing-plans` skill. Each task is a
> checkbox; mark it done when its changes are implemented and its
> Verify command passes.

- **Date**: 2026-12-30
- **Status**: Implemented
- **Design**: [`design.md`](design.md)
- **Roadmap**: [`roadmap.md`](roadmap.md) — slice: docs-and-rollout
- **Depends on**: ci-and-workflows
- **Manual prerequisites**: —
- **Goal**: Add the user README, the contributor DEVELOPMENT guide with the organization move checklist, and the documentation contract tests, and keep the test image able to run the full suite.

## Constraints

- `README.md` covers: supported distributions (Fedora and RHEL/CentOS 8 and later, including CentOS Stream, Rocky Linux, and AlmaLinux); the architecture table (`x86_64`, `aarch64`); key download to `/etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel`; repository file download to `/etc/yum.repos.d/trusttunnel.repo`; `rpm --import`; `dnf makecache`; `dnf install trusttunnel-client trusttunnel`; endpoint setup wizard with suggested paths and permission fix; client setup wizard; systemd enable and start; upgrade and removal; RPM erase behavior and manual cleanup; modified config file `.rpmsave` behavior; troubleshooting; and upstream documentation links.
- Repository URLs and install commands in `README.md` match the design:
  - Landing page: `https://i-zhirov.github.io/trusttunnel-rpm/`
  - Key URL: `https://i-zhirov.github.io/trusttunnel-rpm/keys/trusttunnel.asc`
  - Key install path: `/etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel`
  - Repository file URL: `https://i-zhirov.github.io/trusttunnel-rpm/trusttunnel.repo`
  - Install commands:
    `sudo curl -fsSL https://i-zhirov.github.io/trusttunnel-rpm/keys/trusttunnel.asc -o /etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel`,
    `sudo curl -fsSL https://i-zhirov.github.io/trusttunnel-rpm/trusttunnel.repo -o /etc/yum.repos.d/trusttunnel.repo`,
    `sudo rpm --import /etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel`,
    `sudo dnf makecache`,
    `sudo dnf install trusttunnel-client trusttunnel`.
- `README.md` includes a repository key section with the exact sentence `The repository key fingerprint is shown on the repository landing page.` and shows the `gpg --show-keys --with-colons /etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel` verification command.
- Endpoint steps in `README.md`: `sudo trusttunnel_endpoint --setup-wizard`, suggested `/etc/trusttunnel/` paths (`credentials.toml`, `rules.toml`, `vpn.toml`, `hosts.toml`, `certificate.pem`, `private_key.pem`), permission fix `sudo chown root:trusttunnel /etc/trusttunnel/vpn.toml /etc/trusttunnel/hosts.toml` and `sudo chmod 0640 /etc/trusttunnel/vpn.toml /etc/trusttunnel/hosts.toml`, enable and start `sudo systemctl enable --now trusttunnel.service`.
- Client steps in `README.md`: `sudo trusttunnel_client --setup-wizard --settings /etc/trusttunnel/client.toml`, the exact warning sentence `Generated client configs can contain credentials.`, the `0600 root:root` config mode, and `sudo systemctl enable --now trusttunnel-client.service`.
- Upgrade and removal in `README.md`: `sudo dnf upgrade trusttunnel trusttunnel-client`, `sudo dnf remove trusttunnel trusttunnel-client`, an explicit statement that RPM has no `purge`, manual cleanup with `sudo userdel trusttunnel`, `sudo groupdel trusttunnel`, and `sudo rm -rf /var/lib/trusttunnel`, plus `.rpmsave` for modified config files on erase.
- Troubleshooting in `README.md` covers `sudo modprobe tun`, `resolvectl` and `systemd-resolved`, RHEL 8 having no `systemd-resolved` package, file ownership and group and `chmod`, key import with `rpm --import`, and dnf5 key-import issues with the local key path.
- Upstream links in `README.md`: `https://github.com/TrustTunnel/TrustTunnel` and `https://github.com/TrustTunnel/TrustTunnelClient`.
- `DEVELOPMENT.md` covers: local validation commands; the test layout; the signing secret `RPM_REPO_GPG_PRIVATE_KEY`; key generation and rotation; the packaging revision procedure; the `--publish` CI-only rule; the RPM erase versus Debian purge difference; the first publish checklist; and the organization move checklist.
- `DEVELOPMENT.md` local commands: `npm test`, `node --test scripts/packages.test.js`, `bash scripts/test-integration.sh`, `docker build --target tools -t trusttunnel-rpm-tools .`, and `docker build --target test -t trusttunnel-rpm-test .`.
- `DEVELOPMENT.md` key generation: an RSA 4096 OpenPGP version 4 sign-only key without passphrase, generated with the exact command `gpg --batch --pinentry-mode loopback --passphrase "" --quick-generate-key "TrustTunnel RPM Repository Signing Key" rsa4096 sign never`; the armored secret is exported and stored only in the GitHub Actions secret `RPM_REPO_GPG_PRIVATE_KEY`.
- `DEVELOPMENT.md` key rotation: automated rotation is out of scope. The manual procedure generates a new key, replaces the secret `RPM_REPO_GPG_PRIVATE_KEY` with the new key material, deletes old GitHub Release assets and releases and clears old `assets.json` entries so no old-key `.rpm` files remain in retention (or starts from an empty store), runs the publish workflow with `force`, and announces that users must download and `rpm --import` the new key again. Every retained `.rpm` verifies with the new key before deploy.
- `DEVELOPMENT.md` documents upstream verification with `pgp/upstream-release.asc` and fingerprint `28645AC9776EC4C00BCE2AFC0FE641E7235E2EC6`.
- `DEVELOPMENT.md` revision procedure: bump the revised package's `revision` field in `scripts/packages.js`, run `npm test`, commit and push to `master`, and run the publish workflow; assets are never overwritten; the `--publish` flag is CI-only; RPM has no `purge` while Debian has `purge`.
- `DEVELOPMENT.md` first publish checklist matches design §First Publish: create `i-zhirov/trusttunnel-rpm` with default branch `master`; generate the signing key and store it in `RPM_REPO_GPG_PRIVATE_KEY`; enable Pages with source GitHub Actions; allow Actions to push to `master`; run `publish.yml` manually with `force`; check `keys/trusttunnel.asc`, `trusttunnel.repo`, `repodata/repomd.xml`, `repodata/repomd.xml.asc`, and both packages in an AlmaLinux 8 and a Fedora 45 container; announce the repository.
- `DEVELOPMENT.md` organization move checklist matches design §Move To The TrustTunnel Organization: transfer the repository with GitHub's transfer feature (keep tags, releases, and `.rpm` assets); update `scripts/config.js`, the workflow guard line, and README URLs and run `npm test`; recreate `RPM_REPO_GPG_PRIVATE_KEY` with the same key material; check Pages settings and Actions push permission; run `publish.yml` manually with `force`; announce the new repository file URL and key URL and note that users replace `trusttunnel.repo` because `baseurl` changes.
- Move-safe tests: `scripts/docs.test.js` imports `pagesUrl`, `keyUrl`, `keyInstallPath`, and `repoFileUrl` from `scripts/config.js` and asserts the README contains those derived URLs and paths. `scripts/workflows.test.js` derives the publish guard expectation from `repoSlug` imported from `scripts/config.js`. `scripts/packages.test.js` config tests assert the derivation of `repoUrl`, `pagesUrl`, `keyUrl`, `repoFileUrl`, and `templateValues` from `repoSlug` and the unchanged constants instead of hardcoding the default owner and repository name. After the organization move, no test file needs edits.
- `scripts/docs.test.js` contract tests read `README.md` and `DEVELOPMENT.md` with text and regex checks. They need no tools and no network.
- `Dockerfile` test stage copies `README.md` and `DEVELOPMENT.md` so `npm test` inside the image runs the docs contract tests. `scripts/workflows.test.js` `test_image_definition` asserts both files are copied.
- No transient references (plan/design/roadmap paths, task numbers, requirement IDs, slice names) in code, identifiers, test names, strings, or comments.

## Tasks

- [x] **Task 1: User README and README contract tests**
    - **Implements:** FR-037, FR-047, design §Landing Page And README, §Security And Privacy, §Rollout And Compatibility, §Testing Strategy
    - **Create `scripts/docs.test.js`**
        - `readme_install_commands` — reads `README.md` and imports `pagesUrl`, `keyUrl`, `keyInstallPath`, and `repoFileUrl` from `scripts/config.js`. Asserts the README contains those derived values, `/etc/yum.repos.d/trusttunnel.repo`, the five install commands built from those values, the exact sentence `The repository key fingerprint is shown on the repository landing page.`, and the `gpg --show-keys --with-colons /etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel` verification command.
        - `readme_platform_support` — asserts `Fedora`, `RHEL`, `CentOS 8`, `CentOS Stream`, `Rocky`, `AlmaLinux`, and an architecture table with `x86_64` and `aarch64`.
        - `readme_services_and_config` — asserts the endpoint wizard command, all six suggested `/etc/trusttunnel/` paths (`credentials.toml`, `rules.toml`, `vpn.toml`, `hosts.toml`, `certificate.pem`, `private_key.pem`), the exact `sudo chown root:trusttunnel /etc/trusttunnel/vpn.toml /etc/trusttunnel/hosts.toml` and `sudo chmod 0640 /etc/trusttunnel/vpn.toml /etc/trusttunnel/hosts.toml` commands, `sudo systemctl enable --now trusttunnel.service`, the exact `sudo trusttunnel_client --setup-wizard --settings /etc/trusttunnel/client.toml` command, the exact sentence `Generated client configs can contain credentials.`, the `0600 root:root` config mode, and `sudo systemctl enable --now trusttunnel-client.service`.
        - `readme_upgrade_removal_cleanup` — asserts `sudo dnf upgrade trusttunnel trusttunnel-client`, `sudo dnf remove trusttunnel trusttunnel-client`, the exact sentence `RPM has no purge command.`, `.rpmsave`, `sudo userdel trusttunnel`, `sudo groupdel trusttunnel`, and `sudo rm -rf /var/lib/trusttunnel`.
        - `readme_troubleshooting_and_links` — asserts `sudo modprobe tun`, `resolvectl`, `systemd-resolved`, the exact sentence `RHEL 8 has no systemd-resolved package.`, `sudo chown root:trusttunnel`, `sudo chmod 0640`, `rpm --import`, `dnf5`, `file:///etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel`, and both upstream URLs.
    - **Create `README.md`** with the sections required by Constraints.
    - **Verify:** `node --test scripts/docs.test.js`

- [x] **Task 2: DEVELOPMENT guide, move checklist, and docs in the test image**
    - **Implements:** FR-037, FR-047, SC-008, design §Rollout And Compatibility, §First Publish, §Move To The TrustTunnel Organization, §Dockerfile, §Testing Strategy
    - **Modify `scripts/docs.test.js`**
        - `development_commands` — reads `DEVELOPMENT.md` and asserts `npm test`, `node --test scripts/packages.test.js`, `bash scripts/test-integration.sh`, `docker build --target tools -t trusttunnel-rpm-tools .`, `docker build --target test -t trusttunnel-rpm-test .`, `unit`, `contract`, and `integration`.
        - `development_signing_key` — asserts `RPM_REPO_GPG_PRIVATE_KEY`, the exact command `gpg --batch --pinentry-mode loopback --passphrase "" --quick-generate-key "TrustTunnel RPM Repository Signing Key" rsa4096 sign never`, `RSA 4096`, `OpenPGP version 4`, `sign-only`, the rule that the private key exists only in the GitHub Actions secret, the rotation steps (`automated rotation is out of scope`, `replaces the secret RPM_REPO_GPG_PRIVATE_KEY with the new key material`, `deletes old GitHub Release assets and releases`, `clears old assets.json entries`, `runs the publish workflow with force`, `must download and rpm --import the new key again`), and the upstream key path `pgp/upstream-release.asc` with fingerprint `28645AC9776EC4C00BCE2AFC0FE641E7235E2EC6`.
        - `development_revision_and_publish_rules` — asserts `bump the revised package's revision field in scripts/packages.js`, `npm test`, `commit and push to master`, `assets are never overwritten`, `--publish is CI-only`, and `RPM has no purge while Debian has purge`.
        - `development_first_publish` — asserts the first publish checklist from Constraints, including creating `i-zhirov/trusttunnel-rpm`, `master`, `RPM_REPO_GPG_PRIVATE_KEY`, Pages source GitHub Actions, Actions push permission, `publish.yml` with `force`, `keys/trusttunnel.asc`, `trusttunnel.repo`, `repodata/repomd.xml`, `repodata/repomd.xml.asc`, AlmaLinux 8, Fedora 45, and `Announce the repository.`
        - `development_org_move_checklist` — asserts every organization move step from Constraints: `transfer feature`, `tags, releases, and .rpm assets`, `scripts/config.js`, `workflow guard`, `README URLs`, `run npm test`, `recreate RPM_REPO_GPG_PRIVATE_KEY with the same key material`, `Pages settings`, `Actions push permission`, `publish.yml` with `force`, `new repository file URL and key URL announcement`, `users replace trusttunnel.repo because baseurl changes`, and that no test file edits are required.
    - **Modify `scripts/packages.test.js`** config tests to assert derived values from `repoSlug` and unchanged constants instead of hardcoding the default owner/name, as described in Constraints.
    - **Modify `scripts/workflows.test.js`**
        - `test_image_definition` asserts `README.md` and `DEVELOPMENT.md` are copied into the test image.
        - `publish_workflow` derives the expected guard from `repoSlug` imported from `scripts/config.js` instead of the hardcoded literal.
    - **Modify `Dockerfile`** test stage to copy `README.md` and `DEVELOPMENT.md` into `/work`.
    - **Create `DEVELOPMENT.md`** with the sections required by Constraints.
    - **Verify:** `node --test scripts/docs.test.js`, `node --test scripts/workflows.test.js`, `npm test`, and `docker build --target test -t trusttunnel-rpm-test .`

## Deviations

- The repository signing key does not exist until the first publish. `README.md`
  therefore states that the key fingerprint is shown on the landing page and
  shows how to inspect the downloaded key instead of hardcoding a fingerprint.
  Design §Security And Privacy was updated.
- Because retained `.rpm` assets are signed by the current repository key and
  assets are never overwritten, key rotation requires clearing the old store
  before rebuilding with the new key. The manual rotation procedure documents
  deleting old release assets and releases and clearing old `assets.json`
  entries, then running the publish workflow with `force`.
- Config, workflow, and docs contract tests derive expected values from
  `scripts/config.js` so the organization move updates only config, the
  workflow guard, README URLs, the secret, and Pages settings.
