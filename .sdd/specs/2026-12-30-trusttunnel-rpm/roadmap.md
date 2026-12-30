# TrustTunnel RPM Repository Roadmap

> Each slice gets its own plan, written when the slice starts. Execute a
> slice with the `executing-plans` skill.

- **Date**: 2026-12-30
- **Status**: Implemented
- **Design**: [.sdd/specs/2026-12-30-trusttunnel-rpm/design.md](design.md)
- **Strategy**: Cut the work along the design component boundaries so each
  slice has one verifiable layer and a small unit or contract test surface.
  Slice 1 fixes the manifest, rules, and store client first because every
  later slice consumes them. Slice 2 turns the manifest into real RPM
  packages with the tools image. Slice 3 builds the site and local flow
  from those packages. Slice 4 adds the publish state and upload flow to
  the same builder. Slice 5 wires CI and the integration test around the
  complete toolchain. Slice 6 writes the user documents, contract tests,
  and the move checklist. Dependencies are strictly linear because each
  slice consumes the interfaces of the previous one. No slice has a
  manual prerequisite. The first publish, including repository creation,
  signing key and secret setup, Pages setup, and the first forced run, is
  a manual rollout step after Slice 6.

## Slices

### Slice 1 — core-manifest-and-store

Delivers the repository foundation: `package.json` with the `node --test`
script, `LICENSE`, `pgp/upstream-release.asc`, `scripts/config.js`,
`scripts/packages.js`, `scripts/releases.js`, and their unit tests. It
pins the package manifest, arch mapping, anchored asset patterns, version
and release rules, own asset name parsing, retention selection, and the
GitHub Releases API client with pagination, 404, 422, conflict, and digest
rules. It does not build packages, assemble a site, or publish. It stands
alone because the pure rules and the HTTP client are testable without RPM
tools or network access, and every other slice imports these modules.

- **Status:** Implemented
- **Depends on:** —
- **Requirements:** FR-003, FR-004, FR-005, FR-023, FR-027, FR-036
- **Manual prerequisites:** —
- **Plan:** [`plan-core-manifest-and-store.md`](plan-core-manifest-and-store.md)
- **Done when:** The foundation files exist, the manifest and store client
  unit tests pass with `npm test` on a host without RPM tools, and no
  network access is needed for the tests.

### Slice 2 — packaging-and-rpm-build

Delivers the packaging trees `packaging/trusttunnel/` and
`packaging/trusttunnel-client/` with spec templates, units, config
skeletons, and package READMEs. It adds `scripts/rpm.js` for spec
rendering, `rpmbuild`, `rpmsign`, inspection, and signature verification,
plus the `tools` stage of the `Dockerfile` and the RPM build, sign, and
inspect tests. It does not discover upstream releases, build a site, or
publish. It stands alone because the tools image and the RPM tests exercise
the real build, signing, and inspection path on local inputs, and the
package contents, scriptlets, and disabled units are fully covered by spec
and package tests.

- **Status:** Implemented
- **Depends on:** Slice 1
- **Requirements:** FR-001, FR-002, FR-008..018, FR-042..046, SC-006, SC-014
- **Manual prerequisites:** —
- **Plan:** [`plan-packaging-and-rpm-build.md`](plan-packaging-and-rpm-build.md)
- **Done when:** The tools image builds both packages for `x86_64` and
  `aarch64`, the RPM tests cover spec rendering, package contents, modes,
  config flags, requires, scriptlets, signing, inspection, and version-4
  format, and tool-dependent tests skip cleanly on a host without the RPM
  tools.

### Slice 3 — site-and-local-build

Delivers `templates/index.html`, `scripts/site.js`, and the local mode of
`scripts/build-repo.js`. It covers latest upstream discovery, digest and
GPG signature verification, package build, flat site assembly, site
signing, key export, `.repo` generation, landing page rendering, and site
verification. It does not use the GitHub Releases store, write state files,
or run in publish mode. It stands alone because a local run builds a
verified repository from the packages, and the unit and local build tests
cover layout, metadata, signature checks, retained asset handling, and
failure guards.

- **Status:** Implemented
- **Depends on:** Slice 2
- **Requirements:** FR-006, FR-007, FR-019..022, FR-026, FR-048, SC-011
- **Manual prerequisites:** —
- **Plan:** [`plan-site-and-local-build.md`](plan-site-and-local-build.md)
- **Done when:** A local run produces the flat signed site with the
  expected files, verification rejects bad checksums, bad metadata, bad
  signatures, missing digests, and missing upstream arch assets as
  designed, and the site and local build tests pass.

### Slice 4 — publish-state-and-automation

Adds the `--publish` flow to `scripts/build-repo.js`: conflict preflight
over every package, release resolution and creation, uploads with digest
verification, skip and no-downgrade rules, top-3 retention, `assets.json`
and `versions.json` updates, the result file, and the publish unit tests.
It covers package isolation, atomic site output, stale site removal, the
empty-store guard, and the no-work result. It does not add workflows. It
stands alone because the publish flow is tested with a fake GitHub API and
local fixtures, and the state files and result file are checked against
the design contracts.

- **Status:** Implemented
- **Depends on:** Slice 3
- **Requirements:** FR-024, FR-025, FR-028, FR-038..041, SC-005, SC-009, SC-010, SC-012
- **Manual prerequisites:** —
- **Plan:** [`plan-publish-state-and-automation.md`](plan-publish-state-and-automation.md)
- **Done when:** The publish tests cover conflict preflight, upload
  verification, skip and resume, retention, state updates, result file
  shape, package isolation, and failure guards, and a failed package does
  not block the healthy package.

### Slice 5 — ci-and-workflows

Delivers the `test` stage of the `Dockerfile`, `scripts/test-integration.sh`,
`.github/workflows/test.yml`, `.github/workflows/publish.yml`, and the
workflow contract tests. It runs unit, contract, and integration tests on
push and pull request, and the scheduled and manual publish path on the
repository guard. It does not write the user documents. It stands alone
because the workflow contract tests pin triggers, guard, permissions,
concurrency, secret handling, result-file steps, deploy, commit, and test
dispatch, and the integration test validates installs on the target
distributions and QEMU checks.

- **Status:** Implemented
- **Depends on:** Slice 4
- **Requirements:** FR-029..035, FR-047, SC-001..004, SC-007, SC-013
- **Manual prerequisites:** —
- **Plan:** [`plan-ci-and-workflows.md`](plan-ci-and-workflows.md)
- **Done when:** Both workflows pass their contract tests, the integration
  test installs both packages through the signed repository on AlmaLinux
  8, 9, and 10 and Fedora 44 and 45, checks the missing-key negative case,
  checks the `aarch64` binaries under QEMU, and checks erase behavior.

### Slice 6 — docs-and-rollout

Delivers `README.md`, `DEVELOPMENT.md`, the docs contract tests, and the
organization move checklist. It covers user setup, key import, install
commands, setup wizards, systemd enablement, upgrade, erase and manual
cleanup, `.rpmsave` behavior, troubleshooting, development commands,
secret and key setup and rotation, the packaging revision procedure, the
CI-only `--publish` rule, the RPM erase versus Debian purge difference,
and the organization move. It does not change product code. It stands
alone because the docs contract tests pin commands, URLs, key paths,
fingerprints, and checklist content.

- **Status:** Implemented
- **Depends on:** Slice 5
- **Requirements:** FR-037, SC-008
- **Manual prerequisites:** —
- **Plan:** [`plan-docs-and-rollout.md`](plan-docs-and-rollout.md)
- **Done when:** The documents cover every listed topic, the docs contract
  tests pass, and the organization move checklist names the config,
  guard, secret, Pages, and announcement steps.

## Definition Of Done

All slices are Implemented. The design success criteria are met. The full
unit, contract, and integration suite is green. No open Critical or
Important findings remain. The manual first publish from the rollout
section of the design is complete after Slice 6.
