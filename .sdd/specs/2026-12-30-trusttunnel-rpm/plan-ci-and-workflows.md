# TrustTunnel RPM CI And Workflows Implementation Plan

> Execute this plan with the `executing-plans` skill. Each task is a
> checkbox; mark it done when its changes are implemented and its
> Verify command passes.

- **Date**: 2026-12-30
- **Status**: Implemented
- **Design**: [`design.md`](design.md)
- **Roadmap**: [`roadmap.md`](roadmap.md) — slice: ci-and-workflows
- **Depends on**: publish-state-and-automation
- **Manual prerequisites**: —
- **Goal**: Add the Fedora test image stage, the publish and test GitHub workflows, the Docker integration test script, and the workflow and CI contract tests.

## Constraints

- Repository has no npm dependencies. Scripts use Node built-in modules only and tests run with `node --test`.
- Dockerfile keeps the existing `tools` stage (`FROM almalinux:8@sha256:<digest> AS tools`) unchanged and adds a `test` stage: `FROM fedora:44@sha256:<64 lowercase hex digits> AS test`. It installs `ca-certificates`, `rpm-build`, `rpm-sign`, `createrepo_c`, `gnupg2`, `nodejs`, `npm`, `tar`, `gzip`, `cpio`, and `qemu-user-static`, copies `package.json`, `.gitignore`, `LICENSE`, `pgp`, `packaging`, `scripts`, `templates`, and `Dockerfile` into the image, and runs `npm test` during the image build. After Task 2 creates the workflows, the copy list also includes `.github` and `test_image_definition` asserts it.
- Resolve the current fedora:44 index digest with `docker buildx imagetools inspect fedora:44` and pin it in the `FROM` line. Resolve the current commit SHAs for each GitHub Action tag with `git ls-remote <repo> 'refs/tags/<tag>^{}'` and pin all `uses:` entries to 40-character SHAs.
- `.github/workflows/publish.yml`:
  - Triggers: `workflow_dispatch` with boolean input `force`, and `schedule` at `0 6 * * *` UTC.
  - Job guard: `if: github.repository == 'i-zhirov/trusttunnel-rpm' && github.ref == 'refs/heads/master'`.
  - Permissions: `contents: write`, `actions: write`, `pages: write`, `id-token: write`.
  - Concurrency: group `publish-rpm-repo`, `cancel-in-progress: false`.
  - Job: `environment: name: github-pages`, `url: ${{ steps.deployment.outputs.page_url }}`, `timeout-minutes: 30`.
  - Checkout uses a pinned SHA and persisted credentials (default true).
  - Step `Build the tools image`: `docker build --target tools -t trusttunnel-rpm-tools .`.
  - Step removes stale `site` and `.publish-result.json` outputs.
  - Step `Build and publish` (id `build`) has `continue-on-error: true`. It runs the tools container with `/work` mounted and `-w /work`, `GITHUB_TOKEN`, `GITHUB_REPOSITORY`, and `RPM_REPO_GPG_PRIVATE_KEY`. Inside the container: fail early when `RPM_REPO_GPG_PRIVATE_KEY` is empty, import the key into a temporary `GNUPGHOME` with mode 0700, run `npm test`, then run `node scripts/build-repo.js --root /work --site /work/site --publish --sign --result /work/.publish-result.json` plus `--force` when the `force` input is true.
  - Step `Read the publish result` (id `result`): fail immediately when `.publish-result.json` is missing. Set outputs `published` from the result boolean, `changed` from `git status --porcelain -- versions.json assets.json` being non-empty, and `has_errors` from the result package errors and top-level errors combined with the build step outcome.
  - Pages steps run when `steps.result.outputs.published == 'true'`: pinned `actions/configure-pages`, pinned `actions/upload-pages-artifact` with `path: site`, and pinned `actions/deploy-pages` with id `deployment`.
  - Commit step runs when `steps.result.outputs.changed == 'true'`: set `user.name` `github-actions[bot]` and `user.email` `41898282+github-actions[bot]@users.noreply.github.com`, `git add versions.json assets.json`, commit with message `chore: bump RPM package versions`, and `git push origin master`.
  - Dispatch step runs when `steps.result.outputs.published == 'true'`: `gh workflow run test.yml --repo "$GITHUB_REPOSITORY" --ref master` with `GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}`, retried up to 3 attempts, failing when all attempts fail.
  - Final failure step runs when always and after deploy, commit, and dispatch: fail the job when the `build` step outcome is not `success` or the result file reports package or top-level errors.
- `.github/workflows/test.yml`:
  - Triggers: `push`, `pull_request`, `workflow_dispatch`.
  - Permissions: `contents: read` only.
  - Job: `ubuntu-latest`, `timeout-minutes: 45`.
  - Checkout uses a pinned SHA with `persist-credentials: false`.
  - Step runs `bash scripts/test-integration.sh`.
- `scripts/test-integration.sh`:
  - Starts with `set -euo pipefail` and prints logs on failure. Uses a host temporary directory with a trap cleanup. Honors optional `GITHUB_TOKEN` for upstream API requests.
  - Builds the `test` image (`docker build --target test -t trusttunnel-rpm-test .`; `npm test` runs during the build) and the `tools` image (`docker build --target tools -t trusttunnel-rpm-tools .`).
  - Generates one ephemeral RSA 4096 sign-only key without passphrase in a temporary `GNUPGHOME` inside the test image with `gpg --batch --passphrase '' --quick-generate-key`, reads its fingerprint, exports the armored private key to a temporary file, and cleans the keyring with `gpgconf --kill all` under that `GNUPGHOME`.
  - Builds both manifest packages for `x86_64` and `aarch64` from live upstream latest, signs each package, assembles and signs the flat site, and verifies the site by running the local builder in the tools container as the current host user with `HOME=/tmp`: `node scripts/build-repo.js --root /work --sign --site /out/site` with `RPM_REPO_GPG_PRIVATE_KEY` set to the exported private key and `GITHUB_TOKEN` passed through. The site is written under the host temporary directory.
  - Target distribution images are pinned by their current amd64 manifest digests resolved with `docker buildx imagetools inspect <image>` and run with `--platform linux/amd64`: `almalinux:8`, `almalinux:9`, `almalinux:10`, `fedora:44`, and `fedora:45`.
  - For each target image, the container mounts the site read-only at `/repo` and runs: copy the key to `/etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel`, write `/etc/yum.repos.d/trusttunnel.repo` with `baseurl=file:///repo`, `gpgcheck=1`, `repo_gpgcheck=1`, and `gpgkey=file:///etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel`, run `rpm --import` on the key, `dnf makecache -y`, and `dnf install -y --setopt=install_weak_deps=False trusttunnel trusttunnel-client`.
  - Installation checks for each target image: both binaries print a version with `--version`; `rpm -qi` reports expected `Name`, `Version` matching `^\d+\.\d+\.\d+$`, `Release` `1`, `Architecture` `x86_64`, `License` `Apache-2.0`, and `URL` matching the package homepage; `rpm -ql` lists the expected files; config modes and owners are `640 root:trusttunnel` for `vpn.toml` and `hosts.toml` and `600 root:root` for `client.toml`; unit files exist under `/usr/lib/systemd/system`; no unit enablement symlink exists under `/etc/systemd/system`; user and group `trusttunnel` exist.
  - Erase check for each target image: `dnf remove -y trusttunnel` removes the binary, unit, and unmodified config files, and keeps the user and group.
  - Negative key check: in a separate `run_negative_target(image, script)` container run for each target image, mount the site read-only at `/repo`, write `/etc/yum.repos.d/trusttunnel.repo` with `baseurl=file:///repo`, `gpgcheck=1`, `repo_gpgcheck=1`, and `gpgkey=file:///etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel`, do not copy or import the key, run `dnf makecache -y`, and assert a nonzero exit with a signature failure.
  - QEMU check: in the test image with the host temporary directory mounted at `/out`, extract the `aarch64` binaries from the `trusttunnel` and `trusttunnel-client` `.rpm` files in `/out/site` with `rpm2cpio` and `cpio`, and run `--version` with `qemu-aarch64-static` or `qemu-aarch64` from `qemu-user-static`.
  - Exit nonzero on the first failure. Print container logs on failure.
- `scripts/workflows.test.js` contract tests read `Dockerfile`, `.github/workflows/test.yml`, `.github/workflows/publish.yml`, and `scripts/test-integration.sh` and assert the values in Constraints with text and regex checks. No YAML parser dependency.
- No transient references (plan/design/roadmap paths, task numbers, requirement IDs, slice names) in code, identifiers, test names, strings, or comments.
- Tool-dependent unit tests skip when a required tool is absent. Workflow contract tests need no tools and no network.

## Tasks

- [x] **Task 1: Test image stage**
    - **Implements:** FR-047, SC-001, SC-007, SC-013, design §Dockerfile, §Testing Strategy
    - **Create `scripts/workflows.test.js`**
        - `test_image_definition` — reads `Dockerfile` and asserts a `FROM fedora:44@sha256:<64 lowercase hex digits> AS test` line. Extracts the test stage instructions and asserts it installs `ca-certificates`, `rpm-build`, `rpm-sign`, `createrepo_c`, `gnupg2`, `nodejs`, `npm`, `tar`, `gzip`, `cpio`, and `qemu-user-static` as whitespace-delimited tokens. Asserts it copies `package.json`, `.gitignore`, `LICENSE`, `pgp`, `packaging`, `scripts`, `templates`, and `Dockerfile` and runs `npm test`.
    - **Modify `Dockerfile`**
        - Resolve the current `fedora:44` index digest with `docker buildx imagetools inspect fedora:44`.
        - Add a `test` stage after the `tools` stage: `FROM fedora:44@sha256:<digest> AS test`; one `RUN` that runs `dnf install -y ca-certificates rpm-build rpm-sign createrepo_c gnupg2 nodejs npm tar gzip cpio qemu-user-static` and `dnf clean all`; `WORKDIR /work`; copy `package.json`, `.gitignore`, `LICENSE`, `pgp`, `packaging`, `scripts`, `templates`, and `Dockerfile`; `RUN npm test`. Keep the existing `tools` stage unchanged.
    - **Verify:** `node --test scripts/workflows.test.js` and `docker build --target test -t trusttunnel-rpm-test .`

- [x] **Task 2: Test and publish workflows**
    - **Implements:** FR-029..034, FR-047, SC-004, design §Workflows (`publish.yml`, `test.yml`), §Rollout And Compatibility
    - **Modify `scripts/workflows.test.js`**
        - Update `test_image_definition` to assert the test stage copies `.github`.
        - `test_workflow` — reads `.github/workflows/test.yml`. Asserts triggers `push`, `pull_request`, and `workflow_dispatch`; `permissions` block has `contents: read` only; job `ubuntu-latest` and `timeout-minutes: 45`; a pinned `actions/checkout` ref with 40-character SHA and `persist-credentials: false`; and a step running `bash scripts/test-integration.sh`. Asserts no `write` permission appears.
        - `publish_workflow` — reads `.github/workflows/publish.yml`. Asserts triggers `workflow_dispatch` with boolean input `force` and schedule `0 6 * * *`; guard contains `github.repository == 'i-zhirov/trusttunnel-rpm'` and `github.ref == 'refs/heads/master'`; permissions `contents: write`, `actions: write`, `pages: write`, `id-token: write`; concurrency group `publish-rpm-repo` and `cancel-in-progress: false`; `environment: github-pages` with the deployment URL and `timeout-minutes: 30`; every `uses:` line has a 40-character SHA ref; the stale-removal step names `site` and `.publish-result.json`; the `build` step has `continue-on-error: true`, `-w /work`, the secret name `RPM_REPO_GPG_PRIVATE_KEY`, an empty-secret check, the temporary `GNUPGHOME` import, `npm test`, and the `build-repo.js` command with `--root /work --site /work/site --publish --sign --result /work/.publish-result.json` and `--force`; the `result` step fails when the result file is missing and computes `published`, `changed` from `git status --porcelain -- versions.json assets.json`, and `has_errors`; Pages steps use `actions/configure-pages`, `actions/upload-pages-artifact` with `path: site`, and `actions/deploy-pages` with id `deployment`; the commit step uses the bot identity, `git add versions.json assets.json`, commit message `chore: bump RPM package versions`, and `git push origin master`; the dispatch step runs `gh workflow run test.yml --repo "$GITHUB_REPOSITORY" --ref master` with 3 attempts; a final failure step runs when always, after deploy, commit, and dispatch, and checks the build outcome and result-file errors.
    - **Create `.github/workflows/test.yml`** and **`.github/workflows/publish.yml`** per Constraints.
        - Pin Action SHAs: resolve current commit SHAs for `actions/checkout` (v4), `actions/configure-pages` (v5), `actions/upload-pages-artifact` (v3), and `actions/deploy-pages` (v4) with `git ls-remote`.
        - Add `.github` to the test stage `COPY` instructions now that the workflows exist, and update `test_image_definition` to assert `.github` is copied.
        - Implement the result-file step with Node reading `./.publish-result.json` and writing `published`, `changed`, and `has_errors` to `$GITHUB_OUTPUT`. `changed` comes from `git status --porcelain -- versions.json assets.json` being non-empty. `has_errors` is true when the `build` step outcome is not `success` or any package entry has non-empty `errors` or top-level `errors` is non-empty.
        - Implement the final failure step with `if: always()` after deploy, commit, and dispatch; it exits nonzero when `steps.result.outputs.has_errors == 'true'` or `steps.build.outcome != 'success'`.
    - **Verify:** `node --test scripts/workflows.test.js`, `npm test`, and `docker build --target test -t trusttunnel-rpm-test .`

- [x] **Task 3: Integration test script**
    - **Implements:** FR-035, FR-047, SC-001..003, SC-007, SC-013, design §Testing Strategy (Integration Test), §Dockerfile
    - **Modify `scripts/workflows.test.js`**
        - `integration_script_contract` — reads `scripts/test-integration.sh` and asserts: `set -euo pipefail` and a cleanup trap; `GITHUB_TOKEN`; building the `trusttunnel-rpm-test` and `trusttunnel-rpm-tools` images; ephemeral key generation with `--quick-generate-key` and `gpgconf --kill all` under the temporary `GNUPGHOME`; the tools container mounts for the repository at `/work` and the host temporary directory at `/out`; the local builder invocation with `--root /work --sign --site /out/site` and `RPM_REPO_GPG_PRIVATE_KEY`; all five target images `almalinux:8`, `almalinux:9`, `almalinux:10`, `fedora:44`, and `fedora:45` each with a `@sha256:` digest and `--platform linux/amd64`; `rpm --import`, `dnf makecache -y`, `dnf install -y --setopt=install_weak_deps=False trusttunnel trusttunnel-client`, `rpm -qi` field checks for `Name`, `Version`, `Release`, `Architecture`, `License`, and `URL`, config mode checks for `640` and `600`, no enablement symlink check, `dnf remove -y trusttunnel`, the user/group survival check, the `run_negative_target` helper and its missing-key negative `dnf makecache -y` failure check without key copy or import, and the `rpm2cpio`/`cpio` plus `qemu-aarch64` aarch64 `--version` check.
    - **Create `scripts/test-integration.sh`** (executable) per Constraints.
        - Resolve the current amd64 manifest digests for the five target images with `docker buildx imagetools inspect` and pin them.
        - Use helper `run_target(image, script)` that runs the container with `--platform linux/amd64`, mounts the site at `/repo:ro`, and returns the status; use `run_negative_target(image, script)` for the missing-key negative case. Print logs when a check fails.
        - Keep all temporary state under one host `mktemp -d` directory and remove it in the trap. Run tools containers with the repository mounted at `/work`, the host temporary directory mounted at `/out`, `-w /work`, the current-user `--user "$(id -u):$(id -g)"`, and `HOME=/tmp`. Run test containers with the host temporary directory mounted at `/out` for key export and QEMU extraction.
        - Use `-e GITHUB_TOKEN` only when the variable is set.
    - **Verify:** `node --test scripts/workflows.test.js`, `npm test`, and `bash scripts/test-integration.sh`

## Deviations

- Workflow step 5 computes `changed` from `git status --porcelain -- versions.json assets.json` instead of `git diff --quiet`: on the first publish the state files are untracked, so `git diff --quiet` would skip their commit. Design §Workflows step 5 was updated.
- The test stage `COPY` is split into one file `COPY` plus separate directory `COPY` instructions to preserve repository-relative directory layout in `/work`. `test_image_definition` still asserts every copied path.
- Action SHAs were resolved with `git ls-remote <repo> 'refs/tags/<tag>'` because the action tags are lightweight and the `^{}` query returns no output. The resolved values are commit SHAs.
- The integration script creates its temporary directory under the repository root as `.integration-tmp.XXXXXX` because the colima host does not bind-mount `/var/folders`. `.integration-tmp.*` is ignored by `.gitignore` and `.dockerignore`, and the trap removes it.
- The integration negative-key check removes other repo files and adds `--setopt=skip_if_unavailable=False` so dnf4 and dnf5 fail for the missing key on every target. Its grep requires real verification failure phrases, including dnf missing-key messages such as `Failed to retrieve GPG key` and `Failed to read key from file`.
- On arm64/aarch64 hosts, the integration script skips the `almalinux:10` target with a warning when host emulation reports `CPU does not support x86-64-v3`. CI is amd64 and runs that target normally.
- `.dockerignore` is added per the design Repository Layout and ignores `.git`, `.sdd`, `site`, `site-*`, `.publish-result.json`, `.integration-tmp.*`, and `node_modules`.
