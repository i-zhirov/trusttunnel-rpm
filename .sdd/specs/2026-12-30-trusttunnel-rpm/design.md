# TrustTunnel RPM repository — Design

- **Date**: 2026-12-30
- **Status**: Implemented
- **Input**: Package the TrustTunnel client and endpoint for RPM-based
  distributions in a custom repository on GitHub Pages, with automatic
  package updates in CI.

## Index

| Asset | Path | Purpose |
| --- | --- | --- |
| Design document | [`design.md`](design.md) | This document |

All diagrams are inline Mermaid blocks. No other assets exist.

## Context And Problem

TrustTunnel publishes static Linux binaries in GitHub Releases. The client
comes from `TrustTunnel/TrustTunnelClient`. The endpoint comes from
`TrustTunnel/TrustTunnel`. Neither project publishes RPM packages. Users
must download a tarball and install files by hand.

Four sibling projects package TrustTunnel for other platforms:

- `trusttunnel-termux-repo` builds a signed apt repository for Termux from
  the same upstream tarballs. It stores packages as its own GitHub Release
  assets and serves a generated site through GitHub Pages.
- `TrustTunnel/homebrew-tap` generates Homebrew formula blocks from the
  upstream artifacts.
- `TrustTunnel/TrustTunnelNix` packages the client from release binaries
  and the endpoint from source.
- `TrustTunnel/TrustTunnelOpenWrt` builds OpenWrt feeds with signed
  indexes.

All four update through a daily schedule plus manual dispatch. The update
workflow reads `/releases/latest`, verifies the asset, records the version,
pushes to `master`, and starts tests.

The `trusttunnel-deb` project has an approved design for a Debian
repository. This project reuses that design, its component boundaries, its
store rules, and its test layers. It replaces the Debian-specific parts
with RPM-specific parts: `rpmbuild`, `rpmsign`, `createrepo_c`, RPM
scriptlets, `%config(noreplace)`, and dnf repository configuration.

This project gives Fedora and RHEL-family users a normal dnf workflow:

```sh
sudo dnf makecache
sudo dnf install trusttunnel-client trusttunnel
```

The repository starts under `i-zhirov/trusttunnel-rpm`. It moves to the
TrustTunnel organization later.

## Goals And Non-Goals

### Goals

- Publish signed RPM packages for the client and the endpoint from
  upstream release binaries. Do not rebuild TrustTunnel from source.
- Provide full RPM integration: binaries, systemd units, config
  skeletons, service user, scriptlets, and documentation.
- Serve one signed flat RPM repository for both architectures that works
  on Fedora and RHEL/CentOS 8 and later. Use one package asset set for all
  supported distributions.
- Update packages automatically when upstream releases a new version.
- Verify upstream binaries before packaging. Verify the generated
  repository before deploy.
- Keep the move to the TrustTunnel organization small and documented.
- Reuse the design, code structure, and test patterns of
  `trusttunnel-deb` and `trusttunnel-termux-repo`.

### Non-Goals

- Build TrustTunnel from source.
- Publish prerelease, nightly, or beta packages.
- Provide separate repositories or `Release` tags for distribution
  versions or codenames.
- Support architectures with no required upstream artifact, such as
  `armv7hl`, `mips`, `mipsel`, `i386`, `ppc64le`, or `s390x`.
- Package macOS or Windows.
- Automate OpenPGP key rotation.
- Submit packages to Fedora or RHEL distribution repositories.
- Provide a Debian `purge` equivalent. RPM erase keeps users and groups.

## Requirements

### User Scenarios

#### Fresh client install on Fedora (Priority: P1)

A user installs the repository key and the repository file on Fedora
(amd64). The user runs `dnf makecache` and installs `trusttunnel-client`.
The binary reports its version. The systemd unit exists and is disabled.
The user generates a config with `trusttunnel_client --setup-wizard` and
starts the service.

**Acceptance Scenarios**:

1. **Given** a clean Fedora amd64 container with the key at
   `/etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel` and the repository file in
   `/etc/yum.repos.d/trusttunnel.repo`, **When** the user runs
   `dnf makecache` and `dnf install -y --setopt=install_weak_deps=False
   trusttunnel-client`, **Then** dnf verifies the metadata signature and
   the package signature, and installs the package with `ca-certificates`
   and `iproute`.
2. **Given** the installed package, **When** the user runs
   `trusttunnel_client --version`, **Then** it prints the upstream version
   and exits 0.
3. **Given** the installed package, **When** the user checks systemd,
   **Then** `trusttunnel-client.service` is installed under
   `/usr/lib/systemd/system` and no enablement symlink exists.

#### Fresh endpoint install on RHEL-family (Priority: P1)

A user installs `trusttunnel` on an AlmaLinux or RHEL-family host
(amd64). The package creates the `trusttunnel` user and group. Config
skeletons exist in `/etc/trusttunnel` with mode `0640` and owner
`root:trusttunnel`. The service is disabled. The user runs the setup
wizard and enables the service.

**Acceptance Scenarios**:

1. **Given** a clean AlmaLinux 8, 9, or 10 amd64 container with the
   repository key and file, **When** the user installs `trusttunnel`,
   **Then** dnf installs `shadow-utils` and the package files listed in
   the package contents section.
2. **Given** the install finished, **When** the user runs
   `getent passwd trusttunnel` and `getent group trusttunnel`, **Then**
   both entries exist.
3. **Given** the install finished, **When** the user checks
   `/etc/trusttunnel/vpn.toml` and `/etc/trusttunnel/hosts.toml`,
   **Then** both files are config files with mode `0640` and owner
   `root:trusttunnel`.
4. **Given** the user erases the package, **When** the erase finishes,
   **Then** the binary, the unit, and unmodified config files are gone,
   and the user and group remain. The package README documents manual
   cleanup.

#### Automatic upstream update (Priority: P1)

Upstream publishes a new stable client release. No human edits this
repository.

**Acceptance Scenarios**:

1. **Given** `versions.json` records `1.3.0`, **When** the scheduled
   publish workflow runs after upstream publishes `v1.3.1`, **Then** CI
   builds all missing arch packages, signs them, uploads them, rebuilds
   and signs the site, deploys Pages, commits `versions.json`, and
   dispatches tests.
2. **Given** the new site, **When** a user runs `dnf makecache` and
   `dnf upgrade`, **Then** dnf offers the new version.

#### Packaging change without an upstream release (Priority: P2)

The unit file, spec, or scriptlet changes. Upstream has no new release.

**Acceptance Scenarios**:

1. **Given** the manifest revision changes from 1 to 2, **When** the
   publish workflow runs, **Then** CI builds `<version>-2` packages and
   uploads them under the existing release tag without overwriting the
   `<version>-1` assets.
2. **Given** the new site, **When** a user runs `dnf makecache` and
   `dnf upgrade`, **Then** dnf offers `<version>-2`.

#### Blocked publication on verification failure (Priority: P2)

**Acceptance Scenarios**:

1. **Given** an upstream tarball with a bad digest or a bad signature,
   **When** the publish workflow runs, **Then** it fails before any
   upload or Pages deploy, and the live site does not change.
2. **Given** a package that fails `rpmbuild`, `rpmsign`, inspection, or
   site verification, **When** the publish workflow runs, **Then** the
   bad package is not uploaded or indexed.

#### Repository key rejection (Priority: P2)

**Acceptance Scenarios**:

1. **Given** a host with `trusttunnel.repo` and no repository key,
   **When** the user runs `dnf makecache`, **Then** dnf fails the
   metadata signature check.

#### Move to the TrustTunnel organization (Priority: P3)

**Acceptance Scenarios**:

1. **Given** the repository is transferred to the organization and the
   configuration file is updated, **When** the publish workflow runs,
   **Then** the site is served from the new Pages origin and all tests
   pass.

### Functional Requirements

- **FR-001**: The repository MUST build two binary RPM packages:
  `trusttunnel-client` and `trusttunnel`.
- **FR-002**: The builder MUST repackage prebuilt upstream binaries. It
  MUST NOT build TrustTunnel from source.
- **FR-003**: The package manifest MUST map upstream assets to RPM
  architectures exactly as follows:
  - `trusttunnel-client`: `x86_64` from `linux-x86_64`, `aarch64` from
    `linux-aarch64`.
  - `trusttunnel`: `x86_64` from `linux-x86_64`, `aarch64` from
    `linux-aarch64`.
  - Other upstream artifacts, including `linux-armv7`, `linux-mips`, and
    `linux-mipsel`, MUST NOT be packaged.
- **FR-004**: Asset patterns MUST be anchored at `\.tar\.gz$` to exclude
  `-dbgsym` and other assets.
- **FR-005**: The RPM `Version` MUST be the upstream `X.Y.Z` value. The
  RPM `Release` MUST be an integer packaging revision and a manifest
  constant. There MUST be one asset set for all supported distributions.
- **FR-006**: Each upstream asset MUST carry a GitHub API `digest`
  matching `^sha256:[0-9a-f]{64}$`. The builder MUST verify the downloaded
  file against this digest.
- **FR-007**: Each extracted binary MUST have a matching `.sig` file. The
  builder MUST verify it with `gpg --verify` in a temporary `GNUPGHOME`
  against the committed key `pgp/upstream-release.asc`. It MUST check the
  fingerprint `28645AC9776EC4C00BCE2AFC0FE641E7235E2EC6`.
- **FR-008**: The `trusttunnel` package MUST install:
  - `/usr/bin/trusttunnel_endpoint` (`0755 root:root`)
  - `/usr/lib/systemd/system/trusttunnel.service` (`0644 root:root`)
  - `/etc/trusttunnel` (`%dir`, `0755 root:root`, shared with
    `trusttunnel-client`)
  - `/etc/trusttunnel/vpn.toml` (`%config(noreplace)`,
    `0640 root:trusttunnel`)
  - `/etc/trusttunnel/hosts.toml` (`%config(noreplace)`,
    `0640 root:trusttunnel`)
  - `/usr/share/licenses/trusttunnel/LICENSE` (`%license`,
    `0644 root:root`)
  - `/usr/share/doc/trusttunnel/README.md` (`%doc`, `0644 root:root`)
- **FR-009**: The `trusttunnel-client` package MUST install:
  - `/usr/bin/trusttunnel_client` (`0755 root:root`)
  - `/usr/lib/systemd/system/trusttunnel-client.service`
    (`0644 root:root`)
  - `/etc/trusttunnel` (`%dir`, `0755 root:root`, shared with
    `trusttunnel`)
  - `/etc/trusttunnel/client.toml` (`%config(noreplace)`,
    `0600 root:root`)
  - `/usr/share/licenses/trusttunnel-client/LICENSE` (`%license`,
    `0644 root:root`)
  - `/usr/share/doc/trusttunnel-client/README.md` (`%doc`,
    `0644 root:root`)
- **FR-010**: The `trusttunnel` package MUST declare `Requires(pre):
  shadow-utils`. The `trusttunnel-client` package MUST declare
  `Requires: ca-certificates, iproute` and
  `Recommends: systemd-resolved`.
- **FR-011**: Both packages MUST use `License: Apache-2.0`,
  `Packager: TrustTunnel <devteam@adguard.com>`, `Group: Unspecified`,
  and the matching upstream `URL`. Each package MUST have a `Summary` and
  a `Description`.
- **FR-012**: The `trusttunnel.service` unit MUST run
  `/usr/bin/trusttunnel_endpoint /etc/trusttunnel/vpn.toml /etc/trusttunnel/hosts.toml`
  as user and group `trusttunnel`, with `CAP_NET_BIND_SERVICE`, and with
  the hardening directives in the unit section.
- **FR-013**: The `trusttunnel-client.service` unit MUST run
  `/usr/bin/trusttunnel_client --config /etc/trusttunnel/client.toml` as
  root with `CapabilityBoundingSet=CAP_NET_ADMIN CAP_NET_RAW`,
  `AmbientCapabilities=CAP_NET_ADMIN`, and `/dev/net/tun` access.
- **FR-014**: Both units MUST be installed disabled. Scriptlets MUST NOT
  enable or start them. Specs MUST NOT use `%systemd_post` or other
  macros that enable or preset units.
- **FR-015**: `trusttunnel` `%pre` MUST create the `trusttunnel` group
  and system user when missing. `trusttunnel` `%post` MUST set existing
  `/etc/trusttunnel/vpn.toml` and `/etc/trusttunnel/hosts.toml` to
  `root:trusttunnel` and `0640`, run `systemctl daemon-reload`, and run
  `systemctl try-restart trusttunnel.service` when
  `/run/systemd/system` exists.
- **FR-016**: `trusttunnel` `%preun` MUST stop an active service on final
  erase (`$1 -eq 0`) when `/run/systemd/system` exists. `%postun` MUST
  run `systemctl daemon-reload` when `/run/systemd/system` exists. The
  package MUST NOT delete the user, the group, or `/var/lib/trusttunnel`.
  The package README MUST document manual cleanup.
- **FR-017**: `trusttunnel-client` scriptlets MUST handle
  `daemon-reload`, `try-restart`, and stop on final erase. They MUST NOT
  create a user.
- **FR-018**: Config skeletons MUST be comment-only files. They MUST
  point to the matching `--setup-wizard` command. The endpoint skeletons
  MUST list suggested paths under `/etc/trusttunnel` and state that
  generated files must stay readable by group `trusttunnel`. The client
  skeleton MUST state that generated configs can contain credentials.
- **FR-019**: The repository MUST use one flat layout for both
  architectures at the site root. The site root MUST hold all `.rpm`
  files, one `repodata/` directory, `trusttunnel.repo`, `index.html`,
  and `keys/trusttunnel.asc`. The `.repo` `baseurl` MUST be the site
  root.
- **FR-020**: The builder MUST run
  `createrepo_c --checksum sha256 --general-compress-type gz`. It MUST
  NOT use zchunk. It MUST keep the default hashed metadata filenames.
- **FR-021**: The public repository key MUST be served at
  `keys/trusttunnel.asc` as an ASCII-armored export. The site MUST serve
  `trusttunnel.repo` with `gpgcheck=1`, `repo_gpgcheck=1`, and
  `gpgkey=file:///etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel`. The landing
  page MUST include the key URL, key fingerprint, repository file URL,
  versions, and install commands.
- **FR-022**: The builder MUST verify the signed site before deploy:
  - `gpg --verify repodata/repomd.xml.asc repodata/repomd.xml`
  - Each metadata file listed in `repomd.xml` matches its size and
    checksum.
  - `primary.xml.gz` indexes every `.rpm` at the site root with the
    correct checksum, size, name, version, release, and arch.
  - Every `.rpm` passes `rpm --checksig` against a temporary RPM database
    with the public key. A local unsigned test site skips the signature
    checks.
- **FR-023**: Packages MUST be stored as assets of this repository's
  GitHub Releases, tagged `<package>-v<upstreamVersion>`. Asset names
  MUST be `<package>-<upstreamVersion>-<revision>.<arch>.rpm`. The
  builder MUST resolve the target release with
  `GET /repos/{repo}/releases/tags/{tag}`. A 404 means the release is
  missing. A 422 on create MUST re-read the tag and use the existing
  release. Release and asset listings MUST paginate.
- **FR-024**: The builder MUST never overwrite an existing release asset.
  Before the first upload it MUST run a conflict preflight over every
  built asset of every package. For an existing asset name, it MUST
  resolve the SHA-256 from the API `digest` field when present, or
  download and hash the asset otherwise. Same name with the same SHA-256
  is a skip. Same name with a different SHA-256 fails before any upload.
  After each upload, the builder MUST check the returned asset digest
  against the local SHA-256 and fail on a mismatch.
- **FR-025**: The builder MUST skip a package when upstream is older
  than `versions.json`. It MUST also skip a package when upstream is
  equal and the manifest revision is lower than the published revision.
  It MUST NOT downgrade. Before any skip, it MUST confirm that the store
  has assets for the `versions.json` entry. When those assets are
  missing, it MUST report a state error for that package and MUST NOT
  produce an empty site.
- **FR-026**: The builder MUST build only missing arch assets for the
  desired version and revision. When a mapped upstream asset is missing
  for one arch, the builder MUST skip that arch for that version with a
  warning and publish the remaining arches. It MUST fail the package
  when no arches remain. Each mapped arch MUST match exactly one
  upstream asset.
- **FR-027**: The site MUST index the last 3 upstream versions of each
  package. Only versions with at least one valid `.rpm` asset in own
  releases count. Within those versions, the site MUST include every
  valid revision and arch asset. The builder MUST parse own asset names
  strictly with
  `^<package>-(\d+\.\d+\.\d+)-(\d+)\.(x86_64|aarch64)\.rpm$` and ignore
  non-matching assets. It MUST compare upstream versions and revisions
  numerically.
- **FR-028**: The builder MUST update `versions.json` only for packages
  published with a new `(version, revision)`. The builder MUST maintain
  `assets.json` with the SHA-256 of every published `.rpm` asset. It MUST
  verify every retained download against `assets.json` before site
  assembly. When an entry is missing, it MUST resolve the asset digest
  from the GitHub API `digest` and add the entry. It MUST fail on a
  mismatched entry or a missing entry without an API digest. It MUST NOT
  remove existing entries.
- **FR-029**: The publish workflow MUST trigger on schedule `0 6 * * *`
  UTC and on `workflow_dispatch` with a boolean `force` input. It MUST
  guard on `github.repository == 'i-zhirov/trusttunnel-rpm'` and
  `github.ref == 'refs/heads/master'`. It MUST run with `contents:
  write`, `actions: write`, `pages: write`, and `id-token: write`. It
  MUST use concurrency group `publish-rpm-repo` with
  `cancel-in-progress: false`. The job MUST use environment
  `github-pages` and a 30-minute timeout.
- **FR-030**: The publish workflow MUST remove stale `site/` and
  `.publish-result.json` files before the run. It MUST fail early when
  `RPM_REPO_GPG_PRIVATE_KEY` is empty. It MUST import the key into a
  temporary `GNUPGHOME`. It MUST run `npm test` inside the tools
  container, then
  `node scripts/build-repo.js --root /work --site /work/site --publish --sign --result /work/.publish-result.json`,
  with `--force` when requested. It MUST set `continue-on-error: true`
  on the build step.
- **FR-031**: The publish workflow MUST read the result file instead of
  checking directory existence. It MUST fail immediately when the result
  file is missing. It MUST deploy Pages when the result reports
  `published: true`. It MUST commit `versions.json` and `assets.json`
  when they changed, as `github-actions[bot]`, with message
  `chore: bump RPM package versions`, and push `origin master`. It MUST
  fail the job in a final step when the build step failed or the result
  file reports errors.
- **FR-032**: The publish workflow MUST skip Pages deploy, commit, and
  test dispatch when no package needs work and `force` is false.
- **FR-033**: After a successful push that changes `versions.json` or
  `assets.json`, the publish workflow MUST dispatch `test.yml` explicitly
  and MUST retry a failed dispatch up to 3 attempts.
- **FR-034**: The test workflow MUST run on `push`, `pull_request`, and
  `workflow_dispatch` with `contents: read` only. It MUST check out with
  `persist-credentials: false`. It MUST run on `ubuntu-latest` with a
  45-minute timeout and run `bash scripts/test-integration.sh`.
- **FR-035**: The integration test MUST install both packages through
  the signed repository on `almalinux:8`, `almalinux:9`, `almalinux:10`,
  `fedora:44`, and `fedora:45` amd64 images. It MUST check the
  `aarch64` binaries under QEMU. It MUST include a negative check with a
  missing key.
- **FR-036**: Repo slug, branch, site URL, key URL, key install path, and
  repository file values MUST come from `scripts/config.js`. The
  workflow guard stays a literal string in YAML.
- **FR-037**: `README.md` and `DEVELOPMENT.md` MUST document user setup,
  development commands, secret setup, key generation and rotation, the
  packaging revision procedure, the `--publish` CI-only rule, the
  difference between RPM erase and Debian purge, and the organization
  move checklist.
- **FR-038**: Each package MUST be processed independently. A failure in
  one package MUST NOT block building, publishing, or indexing of the
  other package. The builder MUST write a result file (`--result
  <file>`, default `.publish-result.json` under the repo root) with
  per-package status and errors.
- **FR-039**: Site assembly MUST fail when any package has zero retained
  assets. The builder MUST build the site in a temporary directory and
  move it into place only on success. It MUST write the result file at
  the end of the run, including the no-work case.
- **FR-040**: The builder MUST remove stale site output at the start. It
  MUST write `versions.json` and `assets.json` only in publish mode
  after site verification.
- **FR-041**: `--package` MUST be rejected with `--publish`. `--publish`
  MUST require `--sign` and MUST be documented as CI-only.
- **FR-042**: The spec MUST set `%global _rpmformat 4`,
  `%global _binary_payload w2.xzdio`, `%global debug_package %{nil}`,
  `%global _enable_debug_packages 0`, `%global _build_id_links none`,
  `%global __os_install_post %{nil}`, `%global __arch_install_post
  %{nil}`, and `AutoReqProv: no`. It MUST NOT declare `BuildRequires`. It
  MUST use literal paths and no systemd macro package. The builder MUST
  run `rpmbuild -bb --nodeps --target <arch>`.
- **FR-043**: The repository signing key MUST be a new dedicated RSA
  4096-bit OpenPGP version 4 sign-only key without passphrase. The
  private key MUST exist only in the secret `RPM_REPO_GPG_PRIVATE_KEY`.
  The builder MUST sign each `.rpm` with
  `rpmsign --addsign --define "_gpg_name <key id>"`, sign
  `repodata/repomd.xml` with `gpg --batch --yes --local-user <key id>
  --digest-algo SHA256 --detach-sign --armor`, and write
  `repodata/repomd.xml.asc`. It MUST NOT write `repomd.xml.sig`.
- **FR-044**: Before upload, the builder MUST inspect each package with
  `rpm -qp` for name, version, release, arch, license, requires, files,
  modes, config flags, and scriptlets. It MUST verify the signature with
  `rpm --checksig` against a temporary RPM database. It MUST check the
  payload compressor is `xz`. It MUST check the package format is
  version 4 when the rpm tool reports `RPMFORMAT`.
- **FR-045**: All scriptlets MUST use POSIX `sh`. Systemd commands MUST
  be guarded by `[ -d /run/systemd/system ]`. Scriptlets MUST NOT fail
  installation when systemd is absent. `%pre` user and group creation
  MUST be idempotent through `getent` checks.
- **FR-046**: The spec MUST use `%attr` for file modes and owners,
  `%config(noreplace)` for config files, `%license` for the upstream
  license, and `%doc` for the package README. Both packages MUST own
  `/etc/trusttunnel` as `%dir %attr(0755,root,root)` with identical
  attributes.
- **FR-047**: The repository MUST include unit tests, contract tests for
  docs and workflows, and the integration test. The tests MUST pass on
  push and pull request.
- **FR-048**: `templates/index.html` MUST be static HTML with no
  JavaScript. `scripts/site.js` MUST generate the landing page and
  `trusttunnel.repo` from the template and config values.

## Assumptions And Constraints

Decisions taken in the design conversation:

- Supported distributions are Fedora and RHEL/CentOS 8 and later,
  including CentOS Stream, Rocky, and AlmaLinux. One cross-distro
  repository serves them.
- Supported architectures are `x86_64` and `aarch64`. Other upstream
  artifacts are not packaged.
- One package asset set for all distributions. RPM `Version` is the
  upstream `X.Y.Z` value. `Release` is an integer manifest constant.
- Package names are `trusttunnel-client` and `trusttunnel`. Unit names
  match: `trusttunnel-client.service` and `trusttunnel.service`.
- Full RPM integration is in scope: binaries, systemd units, config
  skeletons, service user, scriptlets, and package docs.
- One flat repository tree at the site root for both architectures with
  one `repodata` directory. The `.repo` `baseurl` is the site root.
- The repository uses a new dedicated signing key. The same key signs
  each `.rpm` and `repodata/repomd.xml`. The `.repo` uses the local key
  path `/etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel`.
- Both the GitHub API digest and the upstream GPG signature are
  verified.
- Config skeletons are `%config(noreplace)` files in `/etc/trusttunnel`.
  Units stay disabled at install.
- Upstream state is tracked with `(version, revision)` in
  `versions.json` plus asset hashes in `assets.json`.
- Update trigger is daily at 06:00 UTC plus manual dispatch. Only
  `/releases/latest` is read.
- Assets are stored in this repository's GitHub Releases. The site
  indexes the last 3 upstream versions per package with every valid
  revision and arch asset present.
- A mapped arch with no upstream asset is excluded for that version with
  a warning. Package processing is independent. A package failure does
  not block the other package.
- The project mirrors the `trusttunnel-deb` architecture and automation
  model.
- Tests run in Docker on AlmaLinux and Fedora images, with QEMU checks
  for `aarch64`.
- RPM erase does not remove users or groups, per Fedora packaging
  guidelines. The package README documents manual cleanup.
- Move to the TrustTunnel organization is a later step. It changes
  config, guard, secret, and Pages URL.

Constraints:

- The binaries are static, so packages have no shared library
  dependencies. Automatic dependency generation is disabled.
- RHEL 8 uses rpm 4.14 and dnf4 4.7. RHEL 9 uses rpm 4.16 and dnf4
  4.14. RHEL 10 uses rpm 4.19 and dnf4 4.20. Fedora 44 and 45 use rpm 6
  and dnf5. Packages MUST remain readable by rpm 4.14.
- RPM 6 can write a new package format that rpm 4.14 cannot read. The
  tools image uses AlmaLinux 8 with rpm 4.14 and explicit version-4
  format macros.
- OpenPGP version 6 keys and SHA-3 signatures are not readable by rpm
  4.14. The repository key is version 4 RSA 4096 with SHA-256 signatures.
- dnf4 and dnf5 require `gpgcheck=1` and `repo_gpgcheck=1` explicitly.
  Neither implies the other. The metadata signature file is
  `repodata/repomd.xml.asc`.
- dnf5 has open key-import bugs with remote `https://` `gpgkey` URLs for
  `repo_gpgcheck=1`. The `.repo` uses the local key file path. The README
  includes an explicit `rpm --import` step.
- RHEL 8 has no `systemd-resolved` package. dnf skips an unavailable
  weak dependency. `Recommends: systemd-resolved` is safe.
- `%systemd_post` and related macros can enable or preset units. The
  specs MUST use explicit guarded `systemctl` commands.
- The client `armv7` artifact is soft-float EABI5. It does not map to
  `armv7hl` and is not packaged. `mips` and `mipsel` are not supported by
  the distributions in scope.
- Upstream has no RPM packages, no checksum file, and no separate `.sig`
  asset. The signature file is inside each tarball.
- The client uses external `ip` (`iproute`) and `resolvectl`
  (`systemd-resolved`) commands. The client loads
  `/etc/ssl/certs/ca-certificates.crt` for TLS verification.
- The endpoint listens on port 443 by default. It must bind a privileged
  port while running as a non-root user.
- The tools container needs `rpm-build`, `rpm-sign`, `createrepo_c`,
  `gnupg2`, `tar`, `gzip`, and Node. The test container needs Node,
  `qemu-user-static`, and the RPM tools. Unit tests skip tool-dependent
  cases when a tool is absent on the local host.
- GitHub Actions pushes made with `GITHUB_TOKEN` do not start other
  workflows. The publish workflow dispatches tests explicitly.
- The repository must allow Actions to push directly to `master`.
- GitHub Pages limits are 1 GiB per published site and 100 GiB per month
  of soft bandwidth. Top-3 retention keeps the site small.
- Default branch is `master`, like the sibling repositories.

## Approaches Considered

### Approach A — Mirror `trusttunnel-deb` with RPM tooling (Recommended)

- **Summary**: Node ESM scripts with no dependencies in a Docker tools
  image. RPM commands: `rpmbuild`, `rpmsign`, `createrepo_c`, `gpg`.
  GitHub Releases store the `.rpm` assets. A generated static site on
  GitHub Pages holds the signed flat RPM repository. Two workflows: test
  and publish.
- **Trade-offs**: Reuses the proven layout, skip and resume logic,
  signing flow, test patterns, and workflow structure of
  `trusttunnel-deb`. Replaces the package builder and archive generator
  with RPM tools. Specs and scriptlets are written by hand, so tests must
  cover them. All RPM tools run inside a pinned container. The tools
  image uses AlmaLinux 8 to keep rpm 4.14 output compatible with RHEL 8.
- **Decision**: Chosen. It matches the existing conventions and the
  team's experience, and it keeps the tool set small.

### Approach B — Distro-native packaging with COPR and mock

- **Summary**: Per-distribution spec builds with native `Release` tags
  such as `1.fc45`, `1.el8`, `1.el9`, and `1.el10`. Separate repository
  trees per distribution, built with mock or COPR.
- **Trade-offs**: Gives native distro metadata and build isolation. But
  it splits the asset set per distribution and needs per-distro builds.
  COPR is a separate hosting service and does not match the GitHub Pages
  requirement. This conflicts with one cross-distro repository and one
  asset set.
- **Decision**: Rejected. The agreed scope requires one asset set and
  GitHub Pages hosting.

### Approach C — Minimal flat repository script

- **Summary**: A small shell script with `rpmbuild`, `createrepo_c`, and
  `gpg`. Publish the latest version only to a Pages branch. No GitHub
  Releases store, no `versions.json` or `assets.json`, no retention.
- **Trade-offs**: Fewest moving parts. But old versions disappear on
  every publish, rollback is gone, and it shares little code and test
  structure with the sibling repositories.
- **Decision**: Rejected. Retention, rollback, integrity state, and
  consistency with `trusttunnel-deb` are worth the store.

## Architecture

### Components

| Component | Responsibility | Depends On |
| --- | --- | --- |
| `scripts/config.js` | Repo slug, default branch, site URL, key URL, key install path, repository file values, template links | None |
| `scripts/packages.js` | Package manifest, arch mapping, asset regexes, version and release rules, retention selection, upstream fingerprint | `config.js` |
| `scripts/rpm.js` | Spec rendering, `rpmbuild`, `rpmsign`, package inspection, signature check | `packages.js`, `packaging/`, external tools |
| `scripts/build-repo.js` | Orchestration: latest discovery, skip logic, verification, `.rpm` build, publish, site build, state file update | `packages.js`, `rpm.js`, `releases.js`, `site.js`, external tools |
| `scripts/releases.js` | GitHub Releases API client for own asset store: list, create, upload, download | GitHub API |
| `scripts/site.js` | Flat repository layout, `createrepo_c`, `repomd.xml.asc`, key export, `trusttunnel.repo`, landing page, site verification | `createrepo_c`, `gpg`, `rpm`, templates |
| `packaging/trusttunnel/` | Endpoint spec template, unit, config skeletons, setup doc | None |
| `packaging/trusttunnel-client/` | Client spec template, unit, config skeleton, setup doc | None |
| `pgp/upstream-release.asc` | Upstream release public key for `.sig` verification | None |
| `Dockerfile` | `test` and `tools` images with Node, RPM tools, and GPG | Pinned base images |
| `templates/index.html` | Landing page with install commands and key fingerprint | Values from `site.js` |
| `.github/workflows/test.yml` | Unit and integration tests | Repository |
| `.github/workflows/publish.yml` | Scheduled and manual publish, Pages deploy, state commit, test dispatch | Repository, secrets |

### Diagram

```mermaid
flowchart LR
    subgraph upstream["Upstream GitHub Releases"]
        U1["TrustTunnelClient vX.Y.Z"]
        U2["TrustTunnel vX.Y.Z"]
    end

    subgraph ci["GitHub Actions publish.yml"]
        W1["Tools container: build-repo.js"]
        W2["rpmbuild, rpmsign"]
        W3["createrepo_c and repomd.xml.asc"]
        W4["Pages deploy"]
        W5["versions.json and assets.json commit"]
        W6["Dispatch test.yml"]
    end

    subgraph store["Own GitHub Releases"]
        R1["<pkg>-v<upstreamVersion> assets: .rpm files"]
    end

    subgraph pages["GitHub Pages"]
        P1["index.html, trusttunnel.repo, keys/, *.rpm, repodata/"]
    end

    subgraph user["Fedora or RHEL host"]
        A1["dnf makecache and dnf install"]
        A2["systemd unit and /etc/trusttunnel"]
    end

    U1 --> W1
    U2 --> W1
    W1 --> W2
    W2 --> R1
    R1 --> W3
    W3 --> W4
    W4 --> P1
    W3 --> W5
    W5 --> W6
    P1 --> A1
    A1 --> A2
```

### Repository Layout

```text
.github/workflows/publish.yml
.github/workflows/test.yml
Dockerfile
.dockerignore
.gitignore
package.json
versions.json
assets.json
README.md
DEVELOPMENT.md
LICENSE
pgp/upstream-release.asc
scripts/
  config.js
  packages.js
  rpm.js
  build-repo.js
  releases.js
  site.js
  test-integration.sh
  *.test.js
packaging/
  trusttunnel/
    package.spec.in
    root/usr/lib/systemd/system/trusttunnel.service
    root/etc/trusttunnel/vpn.toml
    root/etc/trusttunnel/hosts.toml
    root/usr/share/doc/trusttunnel/README.md
  trusttunnel-client/
    package.spec.in
    root/usr/lib/systemd/system/trusttunnel-client.service
    root/etc/trusttunnel/client.toml
    root/usr/share/doc/trusttunnel-client/README.md
templates/
  index.html
```

### Site Layout

```text
site/
  index.html
  trusttunnel.repo
  keys/trusttunnel.asc
  trusttunnel-<version>-<release>.x86_64.rpm
  trusttunnel-<version>-<release>.aarch64.rpm
  trusttunnel-client-<version>-<release>.x86_64.rpm
  trusttunnel-client-<version>-<release>.aarch64.rpm
  repodata/<hash>-primary.xml.gz
  repodata/<hash>-filelists.xml.gz
  repodata/<hash>-other.xml.gz
  repodata/repomd.xml
  repodata/repomd.xml.asc
```

The repository file served at the site root:

```ini
[trusttunnel]
name=TrustTunnel
baseurl=https://i-zhirov.github.io/trusttunnel-rpm/
enabled=1
gpgcheck=1
repo_gpgcheck=1
gpgkey=file:///etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel
```

### Data Flow

1. The publish workflow builds the `tools` image and runs
   `build-repo.js` inside it with the repository mounted at `/work`.
2. `build-repo.js` queries
   `https://api.github.com/repos/<upstream>/releases/latest` for both
   packages and processes each package independently.
3. It compares the desired `(version, revision)` with `versions.json`
   and the assets of own release `<package>-v<upstreamVersion>`.
4. For missing arches it downloads the upstream tarball, verifies the
   SHA-256 digest and the GPG signature, extracts the binary and
   `LICENSE`, renders the spec, runs `rpmbuild`, signs the `.rpm`, and
   inspects the package. A package error is recorded and does not stop
   the other package.
5. With `--publish`, it runs the global conflict preflight over all new
   assets, resolves or creates the target releases, uploads the missing
   `.rpm` assets, and verifies each uploaded digest. It updates
   `assets.json`.
6. It gathers retained `.rpm` files from own releases: the top 3
   upstream versions with valid assets, all revisions. It verifies every
   download against `assets.json` and builds the site: copy packages to
   the site root, run `createrepo_c`, sign `repomd.xml` to
   `repomd.xml.asc`, export the public key, write `trusttunnel.repo`, and
   render the landing page. Zero retained assets for a package fails
   site assembly.
7. It verifies the signed site.
8. It writes `versions.json`, `assets.json`, and the result file.
9. The workflow reads the result file and deploys the site to Pages
   when the site was built.
10. When `versions.json` or `assets.json` changed, the workflow commits
    both files, pushes to `master`, and dispatches `test.yml` with
    retries. It fails the job after deploy when the result file reports
    errors.
11. A user installs the key and repository file, runs `dnf makecache`,
    and installs the packages.

### RPM Package Contents

#### `trusttunnel` (endpoint)

| Path | Mode and owner | Notes |
| --- | --- | --- |
| `/usr/bin/trusttunnel_endpoint` | `0755 root:root` | Upstream tarball binary |
| `/usr/lib/systemd/system/trusttunnel.service` | `0644 root:root` | Unit below |
| `/etc/trusttunnel` | `%dir`, `0755 root:root` | Shared with `trusttunnel-client` |
| `/etc/trusttunnel/vpn.toml` | `%config(noreplace)`, `0640 root:trusttunnel` | Comment-only skeleton |
| `/etc/trusttunnel/hosts.toml` | `%config(noreplace)`, `0640 root:trusttunnel` | Comment-only skeleton |
| `/usr/share/licenses/trusttunnel/LICENSE` | `%license`, `0644 root:root` | Upstream `LICENSE` |
| `/usr/share/doc/trusttunnel/README.md` | `%doc`, `0644 root:root` | Setup and permissions steps |

Spec fields: `Name: trusttunnel`, `Version: <upstream>`,
`Release: <revision>`, `Summary: TrustTunnel endpoint`,
`License: Apache-2.0`, `URL: https://github.com/TrustTunnel/TrustTunnel`,
`Packager: TrustTunnel <devteam@adguard.com>`, `Group: Unspecified`,
`Requires(pre): shadow-utils`.

Spec header macros and directives:

```spec
%global _rpmformat 4
%global _binary_payload w2.xzdio
%global debug_package %{nil}
%global _enable_debug_packages 0
%global _build_id_links none
%global __os_install_post %{nil}
%global __arch_install_post %{nil}
AutoReqProv: no
```

Unit `trusttunnel.service`:

```ini
[Unit]
Description=TrustTunnel endpoint
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=trusttunnel
Group=trusttunnel
ExecStart=/usr/bin/trusttunnel_endpoint /etc/trusttunnel/vpn.toml /etc/trusttunnel/hosts.toml
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
StateDirectory=trusttunnel
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

Config skeleton content: comments only. They point to
`sudo trusttunnel_endpoint --setup-wizard` and list the suggested paths
under `/etc/trusttunnel/` for credentials, rules, `vpn.toml`,
`hosts.toml`, and certificates. The skeletons state that generated files
must stay readable by group `trusttunnel`.

Scriptlets:

```sh
%pre
getent group trusttunnel >/dev/null || groupadd -r trusttunnel
getent passwd trusttunnel >/dev/null || \
  useradd -r -g trusttunnel -d /var/lib/trusttunnel -s /sbin/nologin \
          -c "TrustTunnel endpoint" trusttunnel
exit 0

%post
for f in /etc/trusttunnel/vpn.toml /etc/trusttunnel/hosts.toml; do
  if [ -e "$f" ]; then
    chown root:trusttunnel "$f"
    chmod 0640 "$f"
  fi
done
if [ -d /run/systemd/system ]; then
  systemctl daemon-reload >/dev/null 2>&1 || :
  systemctl try-restart trusttunnel.service >/dev/null 2>&1 || :
fi

%preun
if [ $1 -eq 0 ] && [ -d /run/systemd/system ]; then
  systemctl stop trusttunnel.service >/dev/null 2>&1 || :
fi

%postun
if [ -d /run/systemd/system ]; then
  systemctl daemon-reload >/dev/null 2>&1 || :
fi
```

- `%pre` creates the user and group before package files unpack.
  `%attr(0640,root,trusttunnel)` then applies to the config files.
- `%post` re-applies mode and group to existing config files. This
  matches the Debian `postinst` behavior after the setup wizard.
- The package does not use `%systemd_post`. It never enables or starts
  the unit. `try-restart` never starts a stopped service.
- The package does not delete the user, the group, or
  `/var/lib/trusttunnel` on erase. `README.md` documents manual cleanup
  with `userdel`, `groupdel`, and `rm -rf /var/lib/trusttunnel`.

#### `trusttunnel-client`

| Path | Mode and owner | Notes |
| --- | --- | --- |
| `/usr/bin/trusttunnel_client` | `0755 root:root` | Upstream tarball binary |
| `/usr/lib/systemd/system/trusttunnel-client.service` | `0644 root:root` | Unit below |
| `/etc/trusttunnel` | `%dir`, `0755 root:root` | Shared with `trusttunnel` |
| `/etc/trusttunnel/client.toml` | `%config(noreplace)`, `0600 root:root` | Comment-only skeleton |
| `/usr/share/licenses/trusttunnel-client/LICENSE` | `%license`, `0644 root:root` | Upstream `LICENSE` |
| `/usr/share/doc/trusttunnel-client/README.md` | `%doc`, `0644 root:root` | Setup steps |

Spec fields: `Name: trusttunnel-client`, `Version: <upstream>`,
`Release: <revision>`, `Summary: TrustTunnel VPN client`,
`License: Apache-2.0`,
`URL: https://github.com/TrustTunnel/TrustTunnelClient`,
`Packager: TrustTunnel <devteam@adguard.com>`, `Group: Unspecified`,
`Requires: ca-certificates, iproute`,
`Recommends: systemd-resolved`. It uses the same header macros and
directives as `trusttunnel`.

- `ca-certificates` is required because the client loads
  `/etc/ssl/certs/ca-certificates.crt`.
- `iproute` is required because the client runs `ip` commands for the
  TUN device, routes, and rules.
- `systemd-resolved` supplies `resolvectl` for system DNS setup. Without
  it the client warns and continues with the default resolver. RHEL 8
  has no `systemd-resolved` package. dnf skips the unavailable weak
  dependency.

Unit `trusttunnel-client.service`:

```ini
[Unit]
Description=TrustTunnel VPN client
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/bin/trusttunnel_client --config /etc/trusttunnel/client.toml
Restart=always
RestartSec=5
CapabilityBoundingSet=CAP_NET_ADMIN CAP_NET_RAW
AmbientCapabilities=CAP_NET_ADMIN
PrivateDevices=no
DeviceAllow=/dev/net/tun rw
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=/etc/resolv.conf

[Install]
WantedBy=multi-user.target
```

Config skeleton content: comments only. It points to
`sudo trusttunnel_client --setup-wizard` and
`--settings /etc/trusttunnel/client.toml`. It notes that generated
configs can contain credentials.

Scriptlets:

```sh
%post
if [ -d /run/systemd/system ]; then
  systemctl daemon-reload >/dev/null 2>&1 || :
  systemctl try-restart trusttunnel-client.service >/dev/null 2>&1 || :
fi

%preun
if [ $1 -eq 0 ] && [ -d /run/systemd/system ]; then
  systemctl stop trusttunnel-client.service >/dev/null 2>&1 || :
fi

%postun
if [ -d /run/systemd/system ]; then
  systemctl daemon-reload >/dev/null 2>&1 || :
fi
```

#### Shared Packaging Rules

- `renderSpec` replaces `@VERSION@` and `@RELEASE@` in the spec template.
- The builder stages the binary, `LICENSE`, and the packaging root tree
  in `%{_sourcedir}`. `%install` copies them to `%{buildroot}` with
  `install -D` and `cp -a`.
- `rpmbuild -bb --nodeps --target <arch>` builds each package.
  `--target` sets `x86_64` or `aarch64` on the prebuilt binary package.
  No `BuildArch` line is in the spec.
- `%files` uses literal paths and explicit attributes. The spec uses
  `%defattr(-,root,root,-)` and per-file `%attr`.
- No `BuildRequires`. No systemd macro package.
- `rpmsign --addsign --define "_gpg_name <key id>"` signs each package.
- The builder inspects each package with `rpm -qp`: name, version,
  release, arch, license, requires, files, modes, config flags, and
  scriptlets. It checks the signature with `rpm --checksig` against a
  temporary RPM database. It checks `PAYLOADCOMPRESSOR` is `xz`.
- All scriptlets use POSIX `sh` and guarded systemd commands.
- Unit files are regular files under `/usr/lib/systemd/system`. They are
  not config files.

### Repository And Update Details

#### `versions.json`

```json
{
  "trusttunnel": { "version": "1.3.1", "revision": 1 },
  "trusttunnel-client": { "version": "1.3.0", "revision": 1 }
}
```

- Top-level keys are package names in sorted order.
- Each entry has `version` (upstream `X.Y.Z` without `v`) and `revision`
  (positive integer).
- The file has a trailing newline.
- A missing file is treated as empty, which supports the first publish.

#### `assets.json`

```json
{
  "trusttunnel-client-1.3.0-1.x86_64.rpm": "<sha256>",
  "trusttunnel-client-1.3.0-1.aarch64.rpm": "<sha256>"
}
```

- Keys are published `.rpm` asset names in sorted order.
- Values are lowercase 64-character hex SHA-256 values.
- The builder adds an entry after a verified upload. It records a
  verified upload even when another arch of the same package fails. It
  never changes or removes an existing entry.
- Retained downloads and conflict checks use this map as the integrity
  reference. A mismatched entry is a failure. A missing entry is
  resolved from the GitHub API `digest` and added. A missing entry
  without an API digest is a failure.
- The file has a trailing newline. A missing file is treated as empty,
  which supports the first publish.

#### Release Tag And Asset Names

- Own release tag: `<package>-v<upstreamVersion>`, for example
  `trusttunnel-client-v1.3.0`.
- Own release asset and repository file name:
  `<package>-<upstreamVersion>-<revision>.<arch>.rpm`, for example
  `trusttunnel-client-1.3.0-1.x86_64.rpm`.
- The target release is read with
  `GET /repos/{repo}/releases/tags/{tag}`. A 404 means the release is
  missing. A 422 on create re-reads the tag and uses the existing
  release. Release and asset listings paginate.
- Upstream release tag: `vX.Y.Z`. Tags outside `^v\d+\.\d+\.\d+$` fail
  that package. `/releases/latest` excludes prereleases and drafts.
- Upstream asset patterns: client
  `trusttunnel_client-v<ver>-linux-<arch>.tar.gz` and endpoint
  `trusttunnel-v<ver>-linux-<arch>.tar.gz`. Both are matched with
  anchored suffixes: `-linux-x86_64\.tar\.gz$` for `x86_64` and
  `-linux-aarch64\.tar\.gz$` for `aarch64`.

#### Skip And Resume Logic

Each package runs this flow independently. A package error is recorded
in the result file and does not stop the other package.

1. Parse the upstream tag to `version`. A bad tag fails that package.
2. Read the `versions.json` entry for the package.
3. If upstream is older than the entry, or upstream is equal with a
   manifest revision lower than the entry revision, skip the package.
   Before the skip, verify that the store has at least one valid `.rpm`
   asset for the entry's `(version, revision)`. If none exist, record a
   state error for the package. Do not skip silently and do not build an
   empty site.
4. Compute the desired RPM version `version` and release
   `manifest.revision`. Read the assets of own release
   `<package>-v<version>` through the tag endpoint. A package needs work
   when its `versions.json` entry differs from `(version,
   manifest.revision)` or when an expected asset
   `<package>-<version>-<revision>.<arch>.rpm` is missing.
5. For each missing arch, match exactly one upstream asset with the
   anchored regex. More than one match fails that package. Zero matches
   logs a warning and excludes that arch for this version. Zero usable
   arches fails that package.
6. Build only the missing arches. Record per-package status and errors.
7. An older version with partial arch assets is not resumed when
   upstream advances. The per-arch index and all-revision retention keep
   the previous complete assets available for each arch.

When no package needs work, no package failed, and `--force` is false,
the script writes a result with `published: false`, creates no site, and
exits 0. The workflow then skips deploy, commit, and test dispatch.

#### Retention Selection

1. List own releases and assets with pagination. For each package, parse
   asset names strictly with
   `^<package>-(\d+\.\d+\.\d+)-(\d+)\.(x86_64|aarch64)\.rpm$`. Ignore
   assets that do not match, assets of another package, and assets of an
   arch not in the manifest.
2. Group parsed assets per package and upstream version. A version with
   zero parsed assets does not count. Empty releases are ignored.
3. Sort versions numerically and keep the top 3. Within each version
   keep every valid revision and arch asset. The latest version with
   valid assets is always included.
4. Before copying an asset to the site, verify its SHA-256 against
   `assets.json`. A mismatched entry is a failure. A missing entry is
   resolved from the GitHub API `digest` and added. A missing entry
   without an API digest is a failure.
5. Fail site assembly when any package has zero retained assets.
6. Within the repository, dnf selects the highest EVR for each package
   on the client architecture. Old versions and revisions stay
   installable while they remain in the window.

#### Signing And Site Verification

- The repository uses a new dedicated key, separate from the Debian and
  Termux keys.
- Key profile: RSA 4096, OpenPGP version 4, sign-only, no passphrase.
- The private key exists only in the secret `RPM_REPO_GPG_PRIVATE_KEY`.
  Each run imports it into a temporary `GNUPGHOME`.
- The public key is served as ASCII-armored `keys/trusttunnel.asc`.
- Signing order:
  1. Sign each `.rpm` with
     `rpmsign --addsign --define "_gpg_name <key id>"`.
  2. Run `createrepo_c --checksum sha256 --general-compress-type gz`
     over the site root.
  3. Sign `repodata/repomd.xml` with
     `gpg --batch --yes --local-user <key id> --digest-algo SHA256 --detach-sign --armor`
     to produce `repodata/repomd.xml.asc`.
- Site verification before deploy:
  - `gpg --verify repodata/repomd.xml.asc repodata/repomd.xml`.
  - Check every metadata file listed in `repomd.xml` against its size
    and checksum.
  - Parse `primary.xml.gz` and check that every `.rpm` at the site root
    is indexed with the correct checksum, size, name, version, release,
    and arch.
  - Check every `.rpm` signature with `rpm --checksig` against a
    temporary RPM database that holds the public key.

#### Landing Page And README

- `templates/index.html` is static HTML with no JavaScript.
- `site.js` replaces placeholders for the versions table, key URL, key
  fingerprint, key install path, repository file URL, and install
  commands. `site.js` also writes `trusttunnel.repo`.
- `README.md` covers:
  - Supported distributions: Fedora and RHEL/CentOS 8 and later,
    including CentOS Stream, Rocky, and AlmaLinux.
  - The architecture table: `x86_64` and `aarch64`.
  - Key download to `/etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel`.
  - Repository file download to
    `/etc/yum.repos.d/trusttunnel.repo`.
  - `rpm --import`, `dnf makecache`, and `dnf install`.
  - Endpoint setup wizard with suggested paths and permission fix.
  - Client setup wizard.
  - systemd enable and start.
  - Upgrade and removal.
  - RPM erase behavior and manual cleanup with `userdel`, `groupdel`,
    and `rm -rf /var/lib/trusttunnel`. The README explains that RPM has
    no `purge`.
  - Modified config file behavior on erase (`.rpmsave`).
  - Troubleshooting: `modprobe tun`, `resolvectl`, RHEL 8 without
    `systemd-resolved`, file ownership, `chmod`, key import, and dnf5
    key-import issues.
  - Upstream documentation links.
- User install commands in the README:

```sh
sudo curl -fsSL https://i-zhirov.github.io/trusttunnel-rpm/keys/trusttunnel.asc \
  -o /etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel
sudo curl -fsSL https://i-zhirov.github.io/trusttunnel-rpm/trusttunnel.repo \
  -o /etc/yum.repos.d/trusttunnel.repo
sudo rpm --import /etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel
sudo dnf makecache
sudo dnf install trusttunnel-client trusttunnel
```

## Component Interfaces

### `scripts/config.js`

- **Purpose**: Single source for repository identity and user-facing
  URLs.
- **Interface**: Exports `repoSlug` (`i-zhirov/trusttunnel-rpm`),
  `defaultBranch` (`master`), `repoUrl`, `pagesUrl`, `keyPath`
  (`keys/trusttunnel.asc`), `keyUrl`, `keyInstallPath`
  (`/etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel`), `repoFileName`
  (`trusttunnel.repo`), `repoFileUrl`, and the template placeholder
  values. It reads `GITHUB_REPOSITORY` when set and derives the Pages
  URL from the slug. It falls back to `repoSlug`.
- **Failure Modes**: None. Pure constants and URL helpers.

### `scripts/packages.js`

- **Purpose**: Package manifest and pure rules.
- **Interface**: Exports the package list with fields `name`,
  `upstreamRepo`, `binary`, `arches` (RPM arch to asset regex),
  `revision`, `upstreamFingerprint`, `homepage`, `license`, `summary`,
  `requires`, `recommends`, `spec`. Exports helpers:
  `parseUpstreamTag(tag)`, `rpmFileName(pkg, version, release, arch)`,
  `compareVersions(a, b)`, `compareRevisions(a, b)`,
  `parseOwnAssetName(name, pkg)`, `selectAsset(release, pkg, arch)`,
  `requiredAssetName(pkg, version, release, arch)`,
  `selectRetainedAssets(releases, pkg)`, `validateDigest(digest)`.
  `selectRetainedAssets` returns the top 3 versions with at least one
  valid asset and includes every valid revision and arch asset.
  `parseOwnAssetName` applies the strict regex from FR-027 and returns
  `null` for non-matching names.
- **Failure Modes**: Throws on unknown tag form, more than one upstream
  match for an arch, missing or malformed digest, and invalid asset
  names in state files. Reports a missing upstream arch asset as `null`.

### `scripts/rpm.js`

- **Purpose**: Build, sign, and inspect `.rpm` packages.
- **Interface**: `renderSpec(pkg, version, release)` renders
  `packaging/<pkg>/package.spec.in`. `buildRpm({ pkg, version, release,
  arch, binaryPath, licensePath, rootDir, workDir })` stages sources,
  runs `rpmbuild -bb --nodeps --target <arch>`, and returns the package
  path. `signRpm(rpmPath, keyId)` runs `rpmsign --addsign --define
  "_gpg_name <keyId>"`. `inspectRpm(rpmPath)` checks fields, files,
  modes, config flags, requires, scripts, and payload compressor.
  `verifyRpmSignature(rpmPath, publicKeyPath)` runs `rpm --checksig`
  against a temporary RPM database.
- **Failure Modes**: Throws on `rpmbuild` failure, missing packaged file,
  wrong fields, wrong modes, wrong config flags, wrong requires, wrong
  scripts, wrong compressor, signature failure, or inspection mismatch.
  Messages include package, arch, and check name.

### `scripts/build-repo.js`

- **Purpose**: Run the full build and publish flow.
- **Interface**: CLI flags `--root <dir>` (repository root, default
  current directory), `--site <dir>` (output site directory),
  `--publish` (use GitHub Releases as store and upload new packages),
  `--sign` (sign packages and site with `RPM_REPO_GPG_PRIVATE_KEY`),
  `--force` (rebuild site even when no package changed), `--package
  <name>` (limit to one package in local mode; rejected with
  `--publish`), `--result <file>` (result file, default
  `.publish-result.json` under the repo root). Environment:
  `GITHUB_TOKEN`, `GITHUB_REPOSITORY`, `RPM_REPO_GPG_PRIVATE_KEY`.
  `--publish` without `--sign` fails. Local mode without `--publish`
  builds packages into a temporary output and can assemble an unsigned
  site for tests. The result file shape is `{ "published": boolean,
  "packages": { "<name>": { "status":
  "published"|"unchanged"|"skipped"|"failed", "errors": [] } },
  "errors": [] }`. `published` is true when the run produced a valid
  site directory.
- **Failure Modes**: It removes any stale site output at the start. It
  builds the site in a temporary directory and moves it into place only
  on success. It writes the result file whenever possible, including the
  no-work case. It exits nonzero when any package failed or a fatal
  error occurred, for example a missing signing secret, an empty-store
  site guard, or a conflict. Package-level errors do not stop the other
  package. It writes `versions.json` and `assets.json` only in publish
  mode after site verification.

### `scripts/releases.js`

- **Purpose**: GitHub Releases API client.
- **Interface**: `getReleaseByTag(repo, tag)` (returns `null` on 404),
  `listReleases(repo)` with pagination, `listAssets(repo, tag)` with
  pagination, `ensureRelease(repo, tag, name)` (handles HTTP 422 by
  re-reading the tag), `resolveAssetSha256(asset)` (API `digest` when it
  matches `^sha256:[0-9a-f]{64}$`, otherwise download and hash),
  `preflightUploads(repo, plannedAssets)` (global scan over every
  package before the first upload), `uploadAsset(repo, release,
  filePath)`, `verifyUploadedAsset(asset, localSha256)` and
  `downloadAsset(asset)`.
- **Failure Modes**: Throws on HTTP errors. `preflightUploads` throws
  when any existing asset has the same name and a different SHA-256.
  Same name and same SHA-256 returns a skip. `verifyUploadedAsset`
  throws on a digest mismatch. No upload starts before the preflight
  passes for all packages.

### `scripts/site.js`

- **Purpose**: Build and verify the static RPM repository.
- **Interface**: `assembleSite({ rpms, expectedDigests, siteDir, archs,
  keyPath, templatePath, signer, pagesUrl, versions })` verifies each
  `.rpm` SHA-256 against `expectedDigests`, copies the `.rpm` files to
  the site root, runs `createrepo_c --checksum sha256
  --general-compress-type gz`, exports the public key as
  `keys/trusttunnel.asc`, writes `trusttunnel.repo`, renders
  `templates/index.html`, and returns the site index summary. When
  signed, it signs each `.rpm` before `createrepo_c` and signs
  `repodata/repomd.xml` to `repodata/repomd.xml.asc` after it.
  `verifySite(siteDir, publicKeyPath)` runs the checks from FR-022.
  Commands used: `createrepo_c`, `gpg --detach-sign --armor`,
  `gpg --export --armor`, `rpm --checksig`, `gzip`.
- **Failure Modes**: Throws on missing package files, a missing or
  mismatched digest, zero retained assets for a package, createrepo
  failure, signing failure, missing checksum, wrong metadata entry, or
  failed signature verification. The site directory is built in a
  temporary path and moved into place only on success.

### `scripts/test-integration.sh`

- **Purpose**: End-to-end validation.
- **Interface**: Runs with Docker and network access. Uses `test` and
  `tools` images. Exits nonzero on first failure. Honors optional
  `GITHUB_TOKEN`.
- **Failure Modes**: Fails on build error, repository install error,
  wrong package content, missing user creation, failed signature check,
  wrong erase behavior, or QEMU version check failure.

### Workflows

#### `.github/workflows/publish.yml`

- Triggers: `workflow_dispatch` with `inputs.force` boolean, and
  `schedule` at `0 6 * * *`.
- Guard: `if: github.repository == 'i-zhirov/trusttunnel-rpm' &&
  github.ref == 'refs/heads/master'`.
- Permissions: `contents: write`, `actions: write`, `pages: write`,
  `id-token: write`.
- Concurrency: group `publish-rpm-repo`, `cancel-in-progress: false`.
- Job: environment `github-pages`, timeout 30 minutes.
- Steps:
  1. Checkout with a pinned Action SHA and persisted credentials.
  2. Build the `tools` image.
  3. Remove stale `site/` and `.publish-result.json` outputs.
  4. Run the tools container with `/work` mounted, `GITHUB_TOKEN`,
     `GITHUB_REPOSITORY`, and `RPM_REPO_GPG_PRIVATE_KEY`. Fail when the
     secret is empty. Import the key into a temporary keyring. Run
     `npm test` before build in the same container. Run
     `node scripts/build-repo.js --root /work --site /work/site
     --publish --sign --result /work/.publish-result.json` plus
     `--force` when requested. Set `continue-on-error: true` so deploy
     and commit still run for a healthy package.
  5. Read `.publish-result.json`. Fail immediately when the result file
     is missing. Set outputs `published` from the result, `changed` from
     `git status --porcelain -- versions.json assets.json`, and `has_errors`
     from the result errors and the build step outcome.
  6. When `published`: configure Pages, upload the site artifact,
     deploy Pages.
  7. When `changed`: commit `versions.json` and `assets.json` with the
     message `chore: bump RPM package versions` as
     `github-actions[bot]` and push `origin master`.
  8. When `published`: run
     `gh workflow run test.yml --repo "$GITHUB_REPOSITORY" --ref master`
     with up to 3 attempts.
  9. Final step: fail the job when the build step failed or the result
     file reports package errors. This step runs after deploy and
     commit.

#### `.github/workflows/test.yml`

- Triggers: `push`, `pull_request`, `workflow_dispatch`.
- Permissions: `contents: read`. Checkout with
  `persist-credentials: false`.
- Job: `ubuntu-latest`, timeout 45 minutes, runs
  `bash scripts/test-integration.sh`.

### Dockerfile

- Multi-stage with pinned base image digests.
- `tools` target: base `almalinux:8` with `rpm-build`, `rpm-sign`,
  `createrepo_c`, `gnupg2`, `tar`, `gzip`, `ca-certificates`, and Node
  from the AppStream `nodejs` module stream (Node 18 or later). rpm
  4.14 output must be readable on RHEL 8 and newer.
- `test` target: base `fedora:44` with Node, the RPM tools,
  `createrepo_c`, `gnupg2`, and `qemu-user-static`. Runs `npm test`
  during image build. Unit tests on this image also verify that the spec
  renders version-4 format on rpm 6.
- Integration script uses both images and target distribution images
  pinned by digest.

## Data Model

Three small data shapes exist.

`versions.json` holds the published state per package:

```json
{
  "trusttunnel": { "version": "1.3.1", "revision": 1 },
  "trusttunnel-client": { "version": "1.3.0", "revision": 1 }
}
```

Validation rules:

- Keys are manifest package names.
- `version` matches `^\d+\.\d+\.\d+$`.
- `revision` is an integer `>= 1`.
- Missing file means empty state.

`assets.json` holds the integrity state of every published `.rpm`:

```json
{
  "trusttunnel-client-1.3.0-1.x86_64.rpm": "<sha256>",
  "trusttunnel-client-1.3.0-1.aarch64.rpm": "<sha256>"
}
```

Validation rules:

- Keys match the strict asset regex for a manifest package and arch.
- Values match `^[0-9a-f]{64}$`.
- Entries are added after a verified upload. Existing entries never
  change and are never removed.
- A mismatched entry for a retained asset fails site assembly. A missing
  entry is resolved from the GitHub API `digest` and added. A missing
  entry without an API digest fails site assembly.
- Missing file means empty state.

Release asset state is derived from GitHub Releases:

- Release tag: `<package>-v<version>`.
- Asset name: `<package>-<version>-<release>.<arch>.rpm`.
- Presence of an asset with the desired name means that arch is
  published.
- Retention: top 3 upstream versions per package with at least one
  valid `.rpm` asset, with every valid revision and arch asset
  included.

## Error Handling And Edge Cases

| Case | Behavior |
| --- | --- |
| Upstream tag is not `vX.Y.Z` | Fail that package. Upload nothing for it. Continue with the other package. |
| Upstream latest is a prerelease | Ignored by `/releases/latest`. Tag parser still rejects non-stable forms. |
| More than one upstream asset matches an arch | Fail that package. |
| One mapped arch has no upstream asset | Log a warning and exclude that arch for that version. Publish the remaining arches. Fail the package when zero arches remain. |
| Asset has no `digest` or a malformed digest | Fail that package. |
| Download hash differs from digest | Fail that package. |
| `.sig` file is missing | Fail that package. |
| Signature verification fails or key fingerprint differs | Fail that package. |
| Upstream version is older than `versions.json` | Verify store assets for the `versions.json` entry, then skip the package. Never downgrade. |
| Manifest revision is lower than the published revision | Verify store assets, then skip the package. Never downgrade. |
| Store assets for the `versions.json` entry are missing | State error for that package. Do not skip silently. Do not deploy an empty site. |
| `rpmbuild` fails or a packaged file is missing | Fail that package. Upload nothing for it. Continue with the other package. |
| Package inspection finds wrong fields, modes, config flags, requires, or scripts | Fail that package. Never upload. |
| Payload compressor is not `xz` | Fail that package. |
| `rpmsign` fails or the signing key is missing | Fail that package. |
| Same release asset name, same SHA-256 | Skip upload. |
| Same release asset name, different SHA-256 | Global preflight fails before the first upload of any package. Never overwrite. |
| Upload returns a digest that differs from the local SHA-256 | Fail that package. Do not record the asset in `assets.json` or the site. |
| Release tag is missing | 404 from the tag endpoint. Create the release before upload. |
| Release create returns HTTP 422 | Re-read the tag and use the existing release. |
| Release or asset list exceeds 100 items | List with pagination. |
| Previous run failed after uploading some arches | Next run builds only missing arches. |
| Previous run uploaded a new revision for some arches only | All-revision retention keeps the previous revision in the other arch indexes. |
| Previous run deployed Pages but failed before the commit | Next run sees the `versions.json` or `assets.json` mismatch, rebuilds the site from uploaded assets, deploys, and retries the commit. |
| Older version has partial arch assets when upstream advances | It is not resumed. Per-arch indexes keep the previous complete assets available. |
| Empty release or asset name outside the strict regex | Ignored by retention. It does not count as a retained version. |
| A retained download is missing from `assets.json` | Resolve the SHA-256 from the GitHub API `digest` and add the entry. Fail when the API digest is absent. No Pages deploy on failure. |
| A retained download has a different SHA-256 than `assets.json` | Fail site assembly. No Pages deploy. |
| A package has zero retained assets | Fail site assembly. Do not deploy an empty repository. |
| No package needs work and `--force` is false | Exit 0. Write the result file with `published: false`. Create no site. Workflow skips deploy, commit, and test dispatch. |
| `--force` is set | Rebuild the site from retained assets and deploy even when no package changed. The empty-store guard still runs. |
| `--package` is combined with `--publish` | Reject the run. |
| One package fails, the other is healthy | Publish, index, deploy, and commit the healthy package. The final workflow step fails the job after deploy. |
| `RPM_REPO_GPG_PRIVATE_KEY` is empty | Fail before build. |
| `gpg --detach-sign` fails | Fail. No site is moved into place. |
| Site verification finds a missing checksum, wrong primary entry, or bad signature | Fail. No Pages deploy. |
| Test dispatch call fails | Retry up to 3 attempts, then fail the job. |
| Local `--publish` runs during a CI publish | `--publish` is documented as CI-only. Conflict checks prevent overwrite. |
| Missing `vpn.toml` or `hosts.toml` at `%post` | Skip the `chown` and `chmod` for the missing file. |
| Systemd is absent (container) | Scriptlets skip `systemctl` commands. `%pre` user creation still runs. |
| Systemd is present and the unit is stopped | `try-restart` does nothing. The package never starts a stopped unit. |
| Erase of `trusttunnel` | Unmodified config files and the unit are removed. User, group, and `/var/lib/trusttunnel` remain. README documents manual cleanup. |
| Modified config file on erase | RPM keeps a `.rpmsave` copy. README documents this. |
| RHEL 8 has no `systemd-resolved` | dnf skips the weak dependency. Client warns and continues. |
| dnf5 remote key import issue | `.repo` uses the local key path. `rpm --import` is in the README and tested. |
| Missing key on client | `dnf makecache` fails with `repo_gpgcheck=1`. Negative integration check. |
| User or group exists before install | `getent` checks make `%pre` idempotent. |
| GitHub API rate limit | Use `GITHUB_TOKEN` in CI. Local runs without a token may fail. |

Scriptlet and build error rules:

- `%pre` ends with `exit 0` and uses `getent` checks.
- Guarded systemd commands do not fail installation when systemd is
  absent.
- `try-restart` never starts a stopped or disabled service.
- All scriptlets use `|| :` on best-effort commands.
- `rpmbuild` runs with `--nodeps`. The spec has no `BuildRequires`.

## Security And Privacy

- **Upstream authenticity**: Every tarball is checked against the GitHub
  API SHA-256 digest and the detached GPG signature inside the tarball.
  The upstream public key is committed. The fingerprint is checked
  against a manifest constant. A missing or mismatched key fails the
  build.
- **Repository authenticity**: `repodata/repomd.xml` is signed with a
  dedicated RSA 4096-bit version 4 sign-only OpenPGP key without
  passphrase. Every `.rpm` is signed with the same key. The private key
  exists only in the Actions secret `RPM_REPO_GPG_PRIVATE_KEY` and is
  imported into a temporary keyring per run. The public key is served at
  `keys/trusttunnel.asc`. The landing page shows the fingerprint so users
  can check the downloaded key. The README points to the landing page for
  the fingerprint and shows how to inspect the downloaded key.
- **User verification**: README uses a local key file in
  `/etc/pki/rpm-gpg/`, `rpm --import`, and a repository file with
  `gpgcheck=1` and `repo_gpgcheck=1`. dnf and rpm verify the metadata
  and every package.
- **Package permissions**: Endpoint config files may contain credentials
  and are `0640 root:trusttunnel`. The client config is
  `0600 root:root`. Wizard-generated files are documented as needing
  group `trusttunnel` read access.
- **Service sandboxing**: Both units use `NoNewPrivileges`, read-only
  system access (`ProtectSystem=strict`), `ProtectHome`, and `PrivateTmp`.
  The endpoint runs as `trusttunnel` with only `CAP_NET_BIND_SERVICE`.
  The client runs as root with a bounding set of `CAP_NET_ADMIN` and
  `CAP_NET_RAW`, and `AmbientCapabilities=CAP_NET_ADMIN`.
- **CI permissions**: Test workflow has `contents: read`. Publish
  workflow has only the permissions listed above. Actions are pinned by
  commit SHA. Docker base images are pinned by digest.
- **Secrets**: No secret is printed. The key import uses a temporary
  keyring. The workflow fails early if the secret is empty.
- **Unit enablement**: Packages do not enable units. Installing a package
  never starts a VPN service or endpoint without user action.
- **Trust on first use**: Users fetch the key over HTTPS from GitHub
  Pages. The landing page fingerprint lets users verify the key out of
  band, and the README points to it.

## Non-Functional Requirements

- Publish workflow completes well under the 30-minute timeout. Typical
  runs download two to four tarballs and build a handful of small `.rpm`
  files.
- The site stays small under the GitHub Pages limit. Only the last 3
  upstream versions per package are indexed, with every valid revision
  and arch asset. Old GitHub release assets stay in place.
- The update is idempotent and resumable. A rerun after any failure
  converges to the correct state without manual cleanup.
- Each package is processed independently. A persistent failure in one
  package does not block the other package.
- The repository has no npm dependencies. Builds use only Node core
  modules and RPM tools.
- The builder prints clear progress and failure reasons, including
  package, arch, asset, and failed check. It writes the per-package
  status to the result file.
- Tests are hermetic at the unit level and use live upstream releases
  only in the integration test, matching the Termux repository pattern.
- Documentation states all supported architectures and the
  distribution support range.

## Testing Strategy

### Unit Tests (`npm test`, `node --test`)

- `packages.test.js`: manifest contract, tag parsing, anchored asset
  regexes and priority, arch mapping (`x86_64`/`aarch64`), `rpmFileName`,
  numeric version comparison, numeric revision comparison (`10 > 2`),
  strict own asset parsing and ignoring malformed names, digest
  validation, missing and duplicate upstream asset selection,
  all-revision retention (top 3 versions with valid assets, empty
  releases ignored).
- `rpm.test.js`: spec rendering macros and placeholders, `%files` paths
  and attributes, `%config(noreplace)` flags, scriptlet text, no
  `%systemd_post`, no unit enablement, `%license`/`%doc` paths,
  `Requires(pre): shadow-utils`, `Recommends: systemd-resolved`, and
  tool-dependent `rpmbuild`, `rpmsign`, inspection, and signature cases
  when tools exist (skip otherwise).
- `build-repo.test.js`: CLI flags and `--package` with `--publish`
  rejection, `--publish` without `--sign` rejection, skip and
  no-downgrade rules including the state consistency failure, missing
  arch warning and zero-arch package failure, per-package isolation and
  result file shape, older incomplete version behavior, digest mismatch,
  signature failure, staging and package build when tools exist,
  package inspection failures, `assets.json` update and rejected upload
  digest, retained digest verification failure, global conflict
  preflight across packages preventing all uploads, stale site removal,
  atomic site output, force with empty store failure, and the no-work
  result.
- `releases.test.js`: request shapes and headers, tag endpoint 404,
  create 422 refetch, pagination for releases and assets, digest
  resolution from the API and from download, global preflight, upload
  skip and conflict, post-upload verification, download.
- `site.test.js`: flat repository layout, createrepo metadata stanzas
  and filenames, `trusttunnel.repo` content with `gpgcheck=1`,
  `repo_gpgcheck=1`, and the local key path, key export, landing page
  rendering, signed `repomd.xml.asc` verification with an ephemeral key,
  site verification failure on missing file or bad checksum, zero
  retained assets failure, expected digest mismatch failure, and
  multiple revisions in the repository.
- `docs.test.js` and `workflows.test.js`: static assertions for README
  and DEVELOPMENT content, URLs, key path, commands, workflow triggers,
  guard, permissions, concurrency, secret name, pinned action SHAs,
  architecture table, result-file steps, `continue-on-error` on build,
  the final failure step, dispatch retries, and the `assets.json`
  commit.

### Integration Test (`scripts/test-integration.sh`)

1. Build the `test` image. `npm test` runs inside.
2. Build the `tools` image. Build both packages for `x86_64` and
   `aarch64` from live upstream latest into a temporary directory.
3. Generate an ephemeral RSA 4096 sign-only key. Assemble and sign the
   site.
4. For each target image `almalinux:8`, `almalinux:9`, `almalinux:10`,
   `fedora:44`, and `fedora:45` (amd64, pinned by digest):
   - Mount the site read-only and copy the key to
     `/etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel`.
   - Write `trusttunnel.repo` with `baseurl=file:///repo`,
     `gpgcheck=1`, `repo_gpgcheck=1`, and
     `gpgkey=file:///etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel`.
   - Run `rpm --import` on the key, then `dnf makecache -y` and
     `dnf install -y --setopt=install_weak_deps=False trusttunnel trusttunnel-client`.
   - Check both `--version` commands. Check `rpm -qi` fields. Check
     `rpm -ql`. Check unit files, config file modes and owners, the
     `trusttunnel` user and group, and that no unit enablement symlink
     exists.
   - Erase `trusttunnel` with `dnf remove -y`. Check that the package
     files, unit, and unmodified config files are gone. Check that the
     user and group remain as documented.
5. Negative check: remove the key and check that `dnf makecache` fails
   with `repo_gpgcheck=1`.
6. Extract the `aarch64` binaries from the `.rpm` packages and run
   `--version` with `qemu-aarch64` or `qemu-aarch64-static` from
   `qemu-user-static`.
7. Print logs on failure. Exit nonzero on first failure.

### Local Validation

- `npm test` works on a host without Docker. Tool-dependent tests skip.
- `bash scripts/test-integration.sh` needs Docker and network access.

### Contract Tests

Follow the `trusttunnel-termux-repo` pattern. `docs.test.js` and
`workflows.test.js` encode the documented commands and workflow shape as
assertions. Update the tests with any intentional change.

## Rollout And Compatibility

### First Publish

1. Create the GitHub repository `i-zhirov/trusttunnel-rpm` with default
   branch `master`.
2. Generate the repo signing key. Use an RSA 4096 version 4 sign-only
   key without passphrase. Store the armored private key in the secret
   `RPM_REPO_GPG_PRIVATE_KEY`.
3. Enable GitHub Pages with source GitHub Actions.
4. Allow workflows to push to `master`.
5. Run `publish.yml` manually with `force` set to true.
6. Check the site: `keys/trusttunnel.asc`, `trusttunnel.repo`,
   `repodata/repomd.xml`, `repodata/repomd.xml.asc`, and both packages in
   an AlmaLinux 8 and a Fedora 45 container.
7. Announce the repository.

`versions.json` and `assets.json` start missing or empty. The first run
builds both packages for both architectures and creates the first
releases.

### Move To The TrustTunnel Organization

Checklist in `DEVELOPMENT.md`:

1. Transfer the repository to the organization with GitHub's transfer
   feature. Tags, releases, and the `.rpm` asset store stay. Do not
   create a new repository and push code.
2. Edit `scripts/config.js` (slug and site URL) and the workflow guard
   line. Update README URLs. Run the docs tests.
3. Recreate the secret `RPM_REPO_GPG_PRIVATE_KEY` in the new repository.
   Reuse the same key material to keep trust.
4. Check Pages settings (source GitHub Actions) and allow Actions to
   push to `master`.
5. Run `publish.yml` manually with `force`.
6. Announce the new repository file URL and key URL. The key material
   does not change, so existing users keep trust. Users replace the
   `trusttunnel.repo` file because `baseurl` changes.

The repository slug is a free choice after the move. `config.js` and the
workflow guard accept any slug.

## Risks

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Upstream changes asset names or archive layout | Build fails loudly | Unit tests and integration test run against live releases. Manifest is one object. |
| Upstream rotates its signing key | Signature verification fails | Committed key update is a small PR. Error names the fingerprint. |
| Newer rpm writes a package RHEL 8 cannot read | Install fails on RHEL 8 | Build in `almalinux:8` (rpm 4.14) with explicit version-4 format and xz payload. Integration test on AlmaLinux 8. |
| Fedora dnf5 `repo_gpgcheck` key-import bugs | `dnf makecache` fails on Fedora | Local key path in `.repo`, explicit `rpm --import`, integration test on Fedora 44/45, README troubleshooting. |
| Hand-written spec or scriptlets miss an edge case | Broken install or erase | Integration tests cover install, erase, user creation, config modes, and absence of systemd. |
| Repo signing key leaks | Attacker can sign repository content | Dedicated key limited to this repo. Rotation procedure documented. Users can pin the fingerprint. |
| Secrets do not carry over after the org move | Publish fails after transfer | Move checklist recreates the secret before the first run. |
| Pages origin changes after the org move | Existing users get repository errors | Announce new repository file URL. Move early while user count is small. |
| Asset conflict after a packaging change without revision bump | Publish fails | Clear error. Documented procedure bumps `revision`. |
| Upstream drops an arch asset | One arch stops updating forever | Arch-level skip with a warning. Manifest change when intentional. |
| One package fails verification, download, or build | The other package stops updating | Independent package processing. Healthy package deploys. Job fails after deploy. |
| Partial upload of a new revision | Another arch loses the version | All-revision retention and per-arch indexes keep the last complete asset per arch. |
| Retained asset is replaced in the release store | Replaced content gets signed | `assets.json` SHA-256 verification before site assembly. |
| GitHub API rate limits | Local or CI run fails | Use `GITHUB_TOKEN`. Error is visible. |
| Daily schedule misses a release | Update is late | Manual `workflow_dispatch` runs the update on demand. |
| createrepo_c output differs from expectation | Broken index | Integration test installs through real dnf on five images. Site verification checks metadata checksums and package entries. |
| GitHub Pages limits or CDN cache | Slow metadata refresh or site limit | Top-3 retention keeps the site small. New metadata filenames and a new `repomd.xml` invalidate the CDN cache. |
| `armv7`, `mips`, `mipsel` users | No package for these architectures | Out of scope and documented. `x86_64` and `aarch64` are the primary targets. |

## Open Questions

No open questions remain. All decisions were resolved during the design
conversation:

- Supported distributions: Fedora and RHEL/CentOS 8 and later, one
  cross-distro repository.
- Architectures: `x86_64` and `aarch64`.
- Release scheme: plain integer `Release`, one asset set.
- Signing: new dedicated key, sign each `.rpm` and `repomd.xml`.
- Repo file key source: local key path
  `/etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel`.
- Packages: `trusttunnel` and `trusttunnel-client`, full integration.
- Repository layout: one flat repository for both architectures.
- Approach: adapt the `trusttunnel-deb` architecture with RPM tools.
- Upstream verification: SHA-256 digest plus GPG signature.
- Config and service state: `%config(noreplace)` skeletons, services
  disabled.
- Erase behavior: follow Fedora guidelines, keep users and groups,
  document manual cleanup.
- Storage and retention: own GitHub Releases, top 3 upstream versions
  indexed with every valid revision and arch asset.
- Package failures are isolated. Missing upstream arch assets exclude
  only that arch. Retained asset integrity uses `assets.json`.

## Success Criteria

- **SC-001**: Clean AlmaLinux 8/9/10 and Fedora 44/45 amd64 hosts install
  `trusttunnel-client` and `trusttunnel` from the signed repository with
  `gpgcheck=1` and `repo_gpgcheck=1`.
- **SC-002**: Both binaries run `--version` on `x86_64` and `aarch64`,
  including the QEMU run for `aarch64`.
- **SC-003**: `dnf makecache` fails when the key is missing.
- **SC-004**: After an upstream release, one scheduled workflow run
  publishes new `.rpm` assets, a new signed site, and a `versions.json`
  commit without manual edits.
- **SC-005**: The publish workflow never overwrites an asset and never
  uploads or deploys after a verification failure.
- **SC-006**: Package erase removes package files and units, keeps the
  user and group per Fedora guidelines, and `README.md` documents manual
  cleanup.
- **SC-007**: Unit tests, contract tests, and the integration test pass
  on push and pull request.
- **SC-008**: The organization move needs only the documented config,
  guard, secret, and Pages updates.
- **SC-009**: A failure in one package does not block the other package.
  The publish workflow deploys the healthy site and fails the job after
  deploy.
- **SC-010**: A retained asset with a mismatched `assets.json` digest,
  or with no digest in either `assets.json` or the API, blocks site
  assembly and deploy.
- **SC-011**: A missing upstream arch asset excludes only that arch.
  Other arches publish.
- **SC-012**: A partial revision upload never removes another arch's
  previous revision from the index.
- **SC-013**: Packages built in the tools image install on AlmaLinux 8
  (rpm 4.14) with version-4 format, xz payload, and valid signatures.
- **SC-014**: Units install disabled with no enablement symlink.
  Scriptlets never start a stopped service.
