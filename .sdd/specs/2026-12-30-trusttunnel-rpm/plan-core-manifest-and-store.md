# TrustTunnel RPM Core Manifest And Store Implementation Plan

> Execute this plan with the `executing-plans` skill. Each task is a
> checkbox; mark it done when its changes are implemented and its
> Verify command passes.

- **Date**: 2026-12-30
- **Status**: Implemented
- **Design**: [`design.md`](design.md)
- **Roadmap**: [`roadmap.md`](roadmap.md) — slice: core-manifest-and-store
- **Depends on**: —
- **Manual prerequisites**: —
- **Goal**: Create the repository foundation, the package manifest and pure rules, and the GitHub Releases API client for the TrustTunnel RPM repository.

## Constraints

- The repository has no npm dependencies. Scripts use Node built-in modules only. Tests run with `node --test`. Node 18 or a later version is required.
- `package.json` has name `trusttunnel-rpm`, version `0.0.0`, `private: true`, `type: "module"`, `license: "Apache-2.0"`, `engines.node: ">=18"`, script `test: "node --test"`, and no dependency fields.
- `.gitignore` ignores `site/`, `site-*/`, `node_modules/`, `.DS_Store`, `*.log`, and `.publish-result.json`.
- Packages are `trusttunnel-client` and `trusttunnel`.
- The arch map for both packages is `x86_64` from `linux-x86_64` and `aarch64` from `linux-aarch64`.
- Other upstream artifacts, including `linux-armv7`, `linux-mips`, and `linux-mipsel`, are not packaged.
- Upstream asset patterns are anchored at `\.tar\.gz$`. They exclude `-dbgsym` and other assets.
- Upstream asset names are `trusttunnel_client-v<ver>-linux-<arch>.tar.gz` and `trusttunnel-v<ver>-linux-<arch>.tar.gz`.
- Anchored suffixes are `-linux-x86_64\.tar\.gz$` for `x86_64` and `-linux-aarch64\.tar\.gz$` for `aarch64`.
- The upstream release tag is `vX.Y.Z` and matches `^v\d+\.\d+\.\d+$`. Any other tag form fails that package.
- Upstream tag parsing returns the version without `v`.
- The RPM `Version` is the upstream `X.Y.Z` value. The RPM `Release` is an integer manifest constant. Both packages use manifest revision `1`.
- One asset set serves all supported distributions.
- The upstream asset digest matches `^sha256:[0-9a-f]{64}$`. A missing or malformed digest fails that package.
- The upstream fingerprint is `28645AC9776EC4C00BCE2AFC0FE641E7235E2EC6`. The committed upstream key is `pgp/upstream-release.asc`.
- The own release tag is `<package>-v<upstreamVersion>`.
- The own release asset name is `<package>-<upstreamVersion>-<revision>.<arch>.rpm`.
- Target release reads use `GET /repos/{repo}/releases/tags/{tag}`. HTTP 404 means the release is missing. HTTP 422 on create re-reads the tag and uses the existing release.
- Release listings and asset listings paginate.
- Own asset names parse strictly with `^<package>-(\d+\.\d+\.\d+)-(\d+)\.(x86_64|aarch64)\.rpm$`. Non-matching names are ignored.
- Upstream versions and revisions compare numerically.
- Retention keeps the top 3 upstream versions per package with at least one valid `.rpm` asset. It keeps every valid revision and arch asset within those versions. Empty releases and versions with zero valid assets do not count.
- `versions.json` keys are sorted package names. `version` matches `^\d+\.\d+\.\d+$`. `revision` is an integer `>= 1`. A missing file means empty state. The file ends with a newline.
- `assets.json` keys are sorted published `.rpm` asset names. Values match `^[0-9a-f]{64}$`. A missing file means empty state. The file ends with a newline.
- Config defaults: `repoSlug` `i-zhirov/trusttunnel-rpm`, `defaultBranch` `master`, `repoUrl` `https://github.com/i-zhirov/trusttunnel-rpm`, `pagesUrl` `https://i-zhirov.github.io/trusttunnel-rpm/`, `keyPath` `keys/trusttunnel.asc`, `keyUrl` `https://i-zhirov.github.io/trusttunnel-rpm/keys/trusttunnel.asc`, `keyInstallPath` `/etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel`, `repoFileName` `trusttunnel.repo`, `repoFileUrl` `https://i-zhirov.github.io/trusttunnel-rpm/trusttunnel.repo`.
- `scripts/config.js` reads `GITHUB_REPOSITORY` when set. It derives the Pages URL from the slug and falls back to `repoSlug`.
- Repo slug, branch, site URL, key URL, key install path, and repository file values come from `scripts/config.js`.
- The GitHub API base is `https://api.github.com`. The asset upload base is `https://uploads.github.com`.
- The API client sets `Accept: application/vnd.github+json` and `User-Agent: trusttunnel-rpm`. It sets `Authorization: Bearer <token>` when a token is given.
- `resolveAssetSha256` uses the API `digest` field when it matches `^sha256:[0-9a-f]{64}$`. Otherwise it downloads the asset and hashes it. The result is lowercase 64-character hex without a `sha256:` prefix.
- Preflight fails when an existing asset has the same name and a different SHA-256. Same name and same SHA-256 is a skip. No upload starts before preflight passes for all packages.
- Unit tests are hermetic. They make no network requests and do not need RPM tools.

## Tasks

- [x] **Task 1: Repository foundation and configuration**
    - **Implements:** FR-036, design §`scripts/config.js`, §Components (`pgp/upstream-release.asc`), §Repository Layout
    - **Create `scripts/packages.test.js`**
        - `package_manifest` — reads `package.json` and asserts the fields in Constraints, including the absence of dependency fields.
        - `license_file` — reads `LICENSE` and asserts non-empty text with `Apache License` and `Version 2.0`.
        - `upstream_key_file` — reads `pgp/upstream-release.asc` and asserts the BEGIN and END PGP PUBLIC KEY BLOCK markers and non-empty content.
        - `upstream_key_fingerprint` — skips when `gpg` is not on `PATH`. Imports the key into a temporary `GNUPGHOME` with mode `0700` and asserts fingerprint `28645AC9776EC4C00BCE2AFC0FE641E7235E2EC6`. Removes the temporary directory in `finally`.
        - `config_defaults` — runs a child `node` process with `GITHUB_REPOSITORY` removed from the environment and asserts the nine scalar exports equal the default values in Constraints.
        - `config_reads_github_repository` — runs a child `node` process with `GITHUB_REPOSITORY=example/repo` and asserts `repoSlug`, `repoUrl`, `pagesUrl`, `keyUrl`, `repoFileUrl`, and `templateValues` derive from `example/repo`. Asserts `defaultBranch`, `keyPath`, `keyInstallPath`, and `repoFileName` stay unchanged.
        - `config_template_values` — runs a child `node` process with `GITHUB_REPOSITORY` removed and asserts `templateValues` equals `{ pagesUrl, keyUrl, keyInstallPath, repoFileUrl }` from the same module.
    - **Create `package.json`**
        - Use the exact fields in Constraints.
    - **Create `.gitignore`**
        - Use the exact entries in Constraints.
    - **Create `LICENSE`**
        - Full Apache License 2.0 text.
    - **Create `pgp/upstream-release.asc`**
        - Armored public key for fingerprint `28645AC9776EC4C00BCE2AFC0FE641E7235E2EC6`. Fetch it with `curl -fsSL 'https://keys.openpgp.org/vks/v1/by-fingerprint/28645AC9776EC4C00BCE2AFC0FE641E7235E2EC6' -o pgp/upstream-release.asc`.
    - **Create `scripts/config.js`**
        - Export `repoSlug`, `defaultBranch`, `repoUrl`, `pagesUrl`, `keyPath`, `keyUrl`, `keyInstallPath`, `repoFileName`, `repoFileUrl`, and `templateValues`.
        - Use `process.env.GITHUB_REPOSITORY` when set and non-empty as the effective slug. Otherwise use `i-zhirov/trusttunnel-rpm`.
        - Derive `repoUrl` as `https://github.com/<slug>`. Derive `pagesUrl` as `https://<owner>.github.io/<name>/` from the effective slug. Derive `keyUrl` as `<pagesUrl><keyPath>` and `repoFileUrl` as `<pagesUrl><repoFileName>`.
        - Export `templateValues` as `{ pagesUrl, keyUrl, keyInstallPath, repoFileUrl }`.
    - **Verify:** `node --test scripts/packages.test.js`

- [x] **Task 2: Package manifest and pure rules**
    - **Implements:** FR-003, FR-004, FR-005, FR-027, design §`scripts/packages.js`, §Release Tag And Asset Names, §Retention Selection, §Data Model
    - **Modify `scripts/packages.test.js`**
        - `manifest_contract` — asserts two packages in order `trusttunnel`, `trusttunnel-client`. Each package has exactly the keys `name`, `upstreamRepo`, `binary`, `arches`, `revision`, `upstreamFingerprint`, `homepage`, `license`, `summary`, `requires`, `recommends`, and `spec`. Assert the values pinned in the implementation step below. For `trusttunnel`, assert `arches.x86_64` matches `trusttunnel-v1.3.1-linux-x86_64.tar.gz` and rejects `trusttunnel-v1.3.1-linux-aarch64.tar.gz`, `trusttunnel-v1.3.1-linux-x86_64-dbgsym.tar.gz`, `trusttunnel-v1.3.1-linux-x86_64.tar.gz.sig`, `trusttunnel-v1.3.1-linux-armv7.tar.gz`, `trusttunnel-v1.3.1-linux-mips.tar.gz`, and `trusttunnel-v1.3.1-linux-mipsel.tar.gz`. For `trusttunnel`, assert `arches.aarch64` matches `trusttunnel-v1.3.1-linux-aarch64.tar.gz` and rejects `trusttunnel-v1.3.1-linux-x86_64.tar.gz` and `trusttunnel-v1.3.1-linux-aarch64.tar.gz.sig`. For `trusttunnel-client`, assert `arches.x86_64` matches `trusttunnel_client-v1.3.0-linux-x86_64.tar.gz` and rejects `trusttunnel_client-v1.3.0-linux-aarch64.tar.gz`, `trusttunnel_client-v1.3.0-linux-x86_64-dbgsym.tar.gz`, `trusttunnel_client-v1.3.0-linux-x86_64.tar.gz.sig`, `trusttunnel_client-v1.3.0-linux-armv7.tar.gz`, `trusttunnel_client-v1.3.0-linux-mips.tar.gz`, and `trusttunnel_client-v1.3.0-linux-mipsel.tar.gz`. For `trusttunnel-client`, assert `arches.aarch64` matches `trusttunnel_client-v1.3.0-linux-aarch64.tar.gz` and rejects `trusttunnel_client-v1.3.0-linux-x86_64.tar.gz` and `trusttunnel_client-v1.3.0-linux-aarch64.tar.gz.sig`.
        - `parse_upstream_tag` — `v1.2.3` returns `1.2.3`. Throws for `1.2.3`, `v1.2`, `v1.2.3-rc1`, `v1.2.3.4`, `latest`, and an empty string.
        - `rpm_file_name` — endpoint `trusttunnel-1.3.1-1.x86_64.rpm`, client `trusttunnel-client-1.3.0-1.aarch64.rpm`, and endpoint revision 2 `trusttunnel-1.3.1-2.x86_64.rpm`.
        - `required_asset_name` — returns the same names for both packages and both arches. It agrees with `rpmFileName` for every manifest package and arch.
        - `compare_versions` — `1.10.0 > 1.9.0`, `1.9.0 < 1.10.0`, `1.2.3 == 1.2.3`, and `1.2.10 > 1.2.9`.
        - `compare_revisions` — `10 > 2`, `2 < 10`, and `3 == 3`.
        - `parse_own_asset_name` — endpoint `trusttunnel-1.3.1-1.x86_64.rpm` returns `{ version: "1.3.1", revision: 1, arch: "x86_64" }`. Client `trusttunnel-client-1.3.0-10.aarch64.rpm` returns revision `10`. Returns `null` for `trusttunnel-1.3.1.x86_64.rpm`, `trusttunnel-1.3-1.x86_64.rpm`, `trusttunnel-1.3.1-1.armv7hl.rpm`, `trusttunnel-1.3.1-1.x86_64.rpm.sig`, `trusttunnel-1.3.1-1.x86_64.rpm.sha256`, an asset of the other package, an unrelated package name, and a non-string.
        - `select_asset` — returns the one matching asset and ignores `-dbgsym`, `.sig`, and other arches. Returns `null` when no asset matches. Throws when two assets match the same arch regex. Throws for an arch outside the manifest.
        - `validate_digest` — returns a valid `sha256:` digest with 64 lowercase hex digits. Throws for missing, non-string, `md5:` plus 32 hex digits, uppercase hex, `sha256:` with 63 hex digits, and `sha256:` with 65 hex digits.
        - `select_retained_assets` — uses releases for versions `1.2.0`, `1.3.0`, `1.4.0`, `1.5.0`, `1.10.0`, and `2.0.0`, plus one `trusttunnel-client` release. Version `1.3.0` has no assets. Version `1.5.0` has only non-matching assets. Version `1.4.0` has revisions 1, 2, and 10 across arches. Asserts result versions are `["2.0.0", "1.10.0", "1.4.0"]`. Asserts each entry is `{ version, assets: [{ name, revision, arch, asset }] }`. Asserts assets inside a version sort by revision descending, then arch ascending. Asserts each `asset` is the input asset object. Asserts the input array is unchanged.
    - **Create `scripts/packages.js`**
        - Export `packages` in order `trusttunnel`, `trusttunnel-client`.
        - `trusttunnel` fields: `name: "trusttunnel"`, `upstreamRepo: "TrustTunnel/TrustTunnel"`, `binary: "trusttunnel_endpoint"`, `arches: { x86_64: /-linux-x86_64\.tar\.gz$/, aarch64: /-linux-aarch64\.tar\.gz$/ }`, `revision: 1`, `upstreamFingerprint: "28645AC9776EC4C00BCE2AFC0FE641E7235E2EC6"`, `homepage: "https://github.com/TrustTunnel/TrustTunnel"`, `license: "Apache-2.0"`, `summary: "TrustTunnel endpoint"`, `requires: ["Requires(pre): shadow-utils"]`, `recommends: []`, `spec: "packaging/trusttunnel/package.spec.in"`.
        - `trusttunnel-client` fields: `name: "trusttunnel-client"`, `upstreamRepo: "TrustTunnel/TrustTunnelClient"`, `binary: "trusttunnel_client"`, the same `arches`, `revision: 1`, the same `upstreamFingerprint`, `homepage: "https://github.com/TrustTunnel/TrustTunnelClient"`, `license: "Apache-2.0"`, `summary: "TrustTunnel VPN client"`, `requires: ["Requires: ca-certificates, iproute"]`, `recommends: ["Recommends: systemd-resolved"]`, `spec: "packaging/trusttunnel-client/package.spec.in"`.
        - `parseUpstreamTag(tag) -> string` — matches `^v(\d+\.\d+\.\d+)$` and returns the captured version. Throws for any other form.
        - `rpmFileName(pkg, version, release, arch) -> string` — returns `<package>-<version>-<release>.<arch>.rpm`.
        - `requiredAssetName(pkg, version, release, arch) -> string` — returns the required own-release asset name. It returns the same value as `rpmFileName`.
        - `compareVersions(a, b) -> number` — splits both versions on `.` and compares the three parts numerically. Returns a negative number, zero, or a positive number.
        - `compareRevisions(a, b) -> number` — returns the numeric difference of the two revisions.
        - `parseOwnAssetName(name, pkg) -> { version, revision, arch } | null` — matches the strict regex `^<package>-(\d+\.\d+\.\d+)-(\d+)\.(x86_64|aarch64)\.rpm$` with `pkg.name` as `<package>` and the manifest arches as the alternation. Returns `null` for a non-string or a non-matching name. Returns `revision` as a number.
        - `selectAsset(release, pkg, arch) -> object | null` — throws for an arch outside `pkg.arches`. Filters the release assets with `pkg.arches[arch]`. Returns `null` for zero matches. Throws for more than one match. Returns the single matching asset.
        - `selectRetainedAssets(releases, pkg) -> Array<{ version, assets: Array<{ name, revision, arch, asset }> }>` — parses every asset name with `parseOwnAssetName` and groups valid entries by parsed version. Ignores empty releases and non-matching names. Sorts versions with `compareVersions` in descending order and keeps the top 3. Sorts assets inside a version by revision descending, then arch ascending. Keeps the original asset object in `asset`. Does not mutate the input.
        - `validateDigest(digest) -> string` — accepts `^sha256:[0-9a-f]{64}$` and returns the digest. Throws for any other value.
    - **Verify:** `node --test scripts/packages.test.js`

- [x] **Task 3: GitHub Releases API client**
    - **Implements:** FR-023, FR-024 (release-client subset), design §`scripts/releases.js`, §Release Tag And Asset Names, §Data Model (release asset state), §Error Handling And Edge Cases
    - **Create `scripts/releases.test.js`**
        - `request_shapes_and_headers` — calls the client with a mock `fetchImpl`. Asserts `listReleases` sends `GET https://api.github.com/repos/<repo>/releases?per_page=100&page=1`. Asserts `getReleaseByTag` sends `GET https://api.github.com/repos/<repo>/releases/tags/<tag>`. Asserts `listAssets` sends the tag request, then `GET https://api.github.com/repos/<repo>/releases/<id>/assets?per_page=100&page=1`. Asserts every request has `Accept: application/vnd.github+json`, `User-Agent: trusttunnel-rpm`, and `Authorization: Bearer <token>` when a token is given. Asserts `downloadAsset` sends `GET <browser_download_url>`. Asserts requests without a token omit `Authorization`.
        - `get_release_by_tag_missing` — HTTP 404 returns `null`. HTTP 500 throws with the status and a body snippet. HTTP 200 returns the parsed release object.
        - `ensure_release_existing` — when the tag endpoint returns a release, returns it after one request and sends no POST.
        - `ensure_release_creates` — when the tag endpoint returns 404, sends POST `https://api.github.com/repos/<repo>/releases` with `Content-Type: application/json` and JSON body `{ tag_name, name, draft: false, prerelease: false }`. Returns the created release.
        - `ensure_release_refetches_after_422` — tag endpoint 404, create 422, then tag endpoint 200 returns the existing release after 3 requests. A 422 followed by a missing tag throws with status 422.
        - `list_releases_paginates` — page 1 returns 100 releases and page 2 returns 1 release. Asserts requests use `page=1` then `page=2`, the result has 101 releases in order, and the loop stops on a page with fewer than 100 items.
        - `list_assets_paginates` — tag endpoint returns release id `5`. Asset page 1 returns 100 assets and page 2 returns 1 asset. Asserts asset request URLs use page 1 then page 2 and the result has 101 assets. A missing tag returns `[]` after only the tag request.
        - `resolve_asset_sha256_from_api` — an asset with `digest` equal to `sha256:` plus 64 lowercase hex digits returns the 64 hex digits. The mock fetch throws, proving no request occurs.
        - `resolve_asset_sha256_from_download` — an asset with a missing digest and an asset with a malformed digest both download `browser_download_url` and return the SHA-256 hex of the response bytes.
        - `preflight_marks_uploads` — a planned asset `{ packageName, tag, name, filePath }` with no existing asset returns `{ packageName, tag, name, filePath, action: "upload" }` in input order.
        - `preflight_skips_matching_asset` — an existing same-name asset with an API digest equal to the local file SHA-256 returns `action: "skip"`. No asset download and no POST occur.
        - `preflight_conflict_fails_before_any_upload` — two planned assets: the first is new and the second has an existing same-name asset with a different API digest. Preflight throws an error that names the asset and both digests. No POST request occurs.
        - `preflight_resolves_existing_digest_from_download` — an existing same-name asset without a valid API digest: matching downloaded bytes return `action: "skip"`, and different downloaded bytes throw.
        - `upload_asset_posts_file` — writes a temporary file and sends POST `https://uploads.github.com/repos/<repo>/releases/<id>/assets?name=<encodedName>` with `Content-Type: application/octet-stream`, the file bytes, and the token headers. Returns the response JSON. A non-OK response throws with the status and a body snippet.
        - `verify_uploaded_asset` — an uploaded asset with `digest` equal to `sha256:<local>` returns the local hex. A different digest throws an error that names the asset and both digests. No download occurs for a valid API digest.
        - `download_asset_returns_bytes` — returns the exact response bytes. A non-OK response throws with the status and a body snippet.
        - `download_asset_requires_url` — an asset without `browser_download_url` throws without calling the mock fetch.
        - Each test that writes files creates a temporary directory, cleans it in `finally`, and uses only the mock `fetchImpl`.
    - **Create `scripts/releases.js`**
        - Export `getReleaseByTag(repo, tag, token, fetchImpl = fetch) -> Promise<object | null>`, `listReleases(repo, token, fetchImpl = fetch) -> Promise<Array<object>>`, `listAssets(repo, tag, token, fetchImpl = fetch) -> Promise<Array<object>>`, `ensureRelease(repo, tag, name, token, fetchImpl = fetch) -> Promise<object>`, `resolveAssetSha256(asset, token, fetchImpl = fetch) -> Promise<string>`, `preflightUploads(repo, plannedAssets, token, fetchImpl = fetch) -> Promise<Array<{ packageName, tag, name, filePath, action: "upload" | "skip" }>>`, `uploadAsset(repo, release, filePath, token, fetchImpl = fetch) -> Promise<object>`, `verifyUploadedAsset(asset, localSha256, token, fetchImpl = fetch) -> Promise<string>`, and `downloadAsset(asset, token, fetchImpl = fetch) -> Promise<Buffer>`.
        - Callers pass the token. The module does not read environment variables.
        - Use the API base, upload base, and headers from Constraints. An HTTP error throws with the request context, status, and the first 300 characters of the body.
        - `getReleaseByTag` returns `null` on 404. Any other non-OK response throws. A 200 response returns the parsed JSON.
        - `listReleases` requests `releases?per_page=100&page=<n>` starting at page 1. It concatenates pages and stops when a page returns fewer than 100 entries.
        - `listAssets` resolves the tag with `getReleaseByTag` and returns `[]` when the tag is missing. It then requests `releases/<id>/assets?per_page=100&page=<n>` starting at page 1 and stops when a page returns fewer than 100 entries.
        - `ensureRelease` reads the tag with `getReleaseByTag` and returns an existing release. Otherwise it creates the release with `tag_name: tag`, `name`, `draft: false`, and `prerelease: false`. On HTTP 422 it re-reads the tag with `getReleaseByTag` and returns the existing release. When the re-read also returns `null`, it throws an error that includes status `422` and the tag and request context.
        - `resolveAssetSha256` returns the part after `sha256:` when `asset.digest` matches `^sha256:[0-9a-f]{64}$`. Otherwise it calls `downloadAsset` and returns the SHA-256 hex of the bytes.
        - `preflightUploads` scans every planned asset before any upload. For each planned asset, it lists the current assets of its `tag` with `listAssets`. For an existing asset with the same `name`, it resolves the existing SHA-256 with `resolveAssetSha256` and compares it with the SHA-256 hex of `filePath`. Equal hashes return `action: "skip"`. Different hashes throw with the asset name and both digests. Missing assets return `action: "upload"`.
        - `uploadAsset` reads `filePath`, sends POST `https://uploads.github.com/repos/<repo>/releases/<release.id>/assets?name=<encodeURIComponent(basename(filePath))>` with `Content-Type: application/octet-stream`, and returns the parsed response JSON.
        - `verifyUploadedAsset` resolves the remote SHA-256 with `resolveAssetSha256`. It throws with the asset name and both digests when the result differs from `localSha256`. It returns the verified hex.
        - `downloadAsset` throws when `browser_download_url` is missing. It fetches the URL, throws on a non-OK response, and returns the body as a `Buffer`.
    - **Verify:** `node --test scripts/releases.test.js` and `npm test`

## Deviations

None.
