# TrustTunnel RPM Packaging And RPM Build Implementation Plan

> Execute this plan with the `executing-plans` skill. Each task is a
> checkbox; mark it done when its changes are implemented and its
> Verify command passes.

- **Date**: 2026-12-30
- **Status**: Implemented
- **Design**: [`design.md`](design.md)
- **Roadmap**: [`roadmap.md`](roadmap.md) — slice: packaging-and-rpm-build
- **Depends on**: core-manifest-and-store
- **Manual prerequisites**: —
- **Goal**: Add the endpoint and client packaging trees, the RPM spec renderer, builder, signer, inspector, and signature verifier, and the tools container stage for the TrustTunnel RPM repository.

## Constraints

- The repository builds two binary RPM packages: `trusttunnel` and `trusttunnel-client`.
- The builder repackages prebuilt upstream binaries. It does not build TrustTunnel from source.
- Endpoint packaging files: `packaging/trusttunnel/package.spec.in`, `packaging/trusttunnel/root/usr/lib/systemd/system/trusttunnel.service`, `packaging/trusttunnel/root/etc/trusttunnel/vpn.toml`, `packaging/trusttunnel/root/etc/trusttunnel/hosts.toml`, `packaging/trusttunnel/root/usr/share/doc/trusttunnel/README.md`.
- Client packaging files: `packaging/trusttunnel-client/package.spec.in`, `packaging/trusttunnel-client/root/usr/lib/systemd/system/trusttunnel-client.service`, `packaging/trusttunnel-client/root/etc/trusttunnel/client.toml`, `packaging/trusttunnel-client/root/usr/share/doc/trusttunnel-client/README.md`.
- `trusttunnel` contents: `/usr/bin/trusttunnel_endpoint` (`0755 root:root`); `/usr/lib/systemd/system/trusttunnel.service` (`0644 root:root`); `/etc/trusttunnel` (`%dir`, `0755 root:root`, shared with `trusttunnel-client`); `/etc/trusttunnel/vpn.toml` (`%config(noreplace)`, `0640 root:trusttunnel`); `/etc/trusttunnel/hosts.toml` (`%config(noreplace)`, `0640 root:trusttunnel`); `/usr/share/licenses/trusttunnel/LICENSE` (`%license`, `0644 root:root`); `/usr/share/doc/trusttunnel/README.md` (`%doc`, `0644 root:root`).
- `trusttunnel-client` contents: `/usr/bin/trusttunnel_client` (`0755 root:root`); `/usr/lib/systemd/system/trusttunnel-client.service` (`0644 root:root`); `/etc/trusttunnel` (`%dir`, `0755 root:root`, shared with `trusttunnel`); `/etc/trusttunnel/client.toml` (`%config(noreplace)`, `0600 root:root`); `/usr/share/licenses/trusttunnel-client/LICENSE` (`%license`, `0644 root:root`); `/usr/share/doc/trusttunnel-client/README.md` (`%doc`, `0644 root:root`).
- Both packages own `/etc/trusttunnel` as `%dir %attr(0755,root,root)` with identical attributes.
- Unit files are regular files under `/usr/lib/systemd/system`. They are not config files.
- `trusttunnel` spec fields: `Name: trusttunnel`, `Version: <upstream>`, `Release: <revision>`, `Summary: TrustTunnel endpoint`, `License: Apache-2.0`, `URL: https://github.com/TrustTunnel/TrustTunnel`, `Packager: TrustTunnel <devteam@adguard.com>`, `Group: Unspecified`, `Requires(pre): shadow-utils`.
- `trusttunnel-client` spec fields: `Name: trusttunnel-client`, `Version: <upstream>`, `Release: <revision>`, `Summary: TrustTunnel VPN client`, `License: Apache-2.0`, `URL: https://github.com/TrustTunnel/TrustTunnelClient`, `Packager: TrustTunnel <devteam@adguard.com>`, `Group: Unspecified`, `Requires: ca-certificates, iproute`, `Recommends: systemd-resolved`.
- Each package has a non-empty `%description`.
- Spec header macros and directives, verbatim:
  - `%global _rpmformat 4`
  - `%global _binary_payload w2.xzdio`
  - `%global debug_package %{nil}`
  - `%global _enable_debug_packages 0`
  - `%global _build_id_links none`
  - `%global __os_install_post %{nil}`
  - `%global __arch_install_post %{nil}`
  - `AutoReqProv: no`
- Specs declare no `BuildRequires` and no `BuildArch`. They use literal paths and no systemd macro package.
- `%files` uses `%defattr(-,root,root,-)`, per-file `%attr`, `%config(noreplace)`, `%license`, and `%doc`.
- `renderSpec` replaces `@VERSION@` and `@RELEASE@` in the package spec template.
- The builder stages the binary, `LICENSE`, and the packaging root tree in `%{_sourcedir}`. Binary at `%{_sourcedir}/<binary>`, license at `%{_sourcedir}/LICENSE`, root tree at `%{_sourcedir}/root/`. `%install` copies them to `%{buildroot}` with `install -D` and `cp -a %{_sourcedir}/root/. %{buildroot}/`.
- The builder runs `rpmbuild -bb --nodeps --target <arch>`.
- Units and scriptlets are installed disabled. Scriptlets do not enable or start units. Specs do not use `%systemd_post` or other macros that enable or preset units.
- All scriptlets use POSIX `sh`. Systemd commands are guarded by `[ -d /run/systemd/system ]`. Scriptlets do not fail installation when systemd is absent. `%pre` user and group creation is idempotent through `getent` checks. `%pre` ends with `exit 0`. Best-effort commands use `|| :`. `try-restart` never starts a stopped service.
- `trusttunnel` does not delete the user, the group, or `/var/lib/trusttunnel` on erase. The package README documents manual cleanup with `userdel`, `groupdel`, and `rm -rf /var/lib/trusttunnel`.
- Endpoint config skeletons are comment-only. They point to `sudo trusttunnel_endpoint --setup-wizard`, list suggested paths under `/etc/trusttunnel/` for credentials, rules, `vpn.toml`, `hosts.toml`, and certificates, and state that generated files must stay readable by group `trusttunnel`.
- Client config skeleton is comment-only. It points to `sudo trusttunnel_client --setup-wizard` and `--settings /etc/trusttunnel/client.toml`, and states that generated configs can contain credentials.
- The repository signing key is a new dedicated RSA 4096-bit OpenPGP version 4 sign-only key without passphrase. The private key exists only in the secret `RPM_REPO_GPG_PRIVATE_KEY`.
- Each `.rpm` is signed with `rpmsign --addsign --define "_gpg_name <key id>"`.
- Package inspection uses `rpm -qp` for name, version, release, arch, license, requires, files, modes, config flags, and scriptlets. It checks `PAYLOADCOMPRESSOR` is `xz`. It checks package format is version `4` when the rpm tool reports `RPMFORMAT`.
- Package signatures are verified with `rpm --checksig` against a temporary RPM database that holds the public key.
- Package errors include the package name, arch when known, and check name.
- Tools image base is `almalinux:8` pinned by digest. It installs `rpm-build`, `rpm-sign`, `createrepo_c`, `gnupg2`, `tar`, `gzip`, `ca-certificates`, and Node from the AppStream `nodejs` module stream (Node 18 or later). This plan uses the `nodejs:18` module stream.
- RHEL 8 uses rpm 4.14; RHEL 9 uses rpm 4.16; RHEL 10 uses rpm 4.19; Fedora 44 and Fedora 45 use rpm 6. Packages must remain readable by rpm 4.14. The tools image uses AlmaLinux 8 with rpm 4.14 and explicit version-4 format macros.
- The repository has no npm dependencies. Scripts use Node built-in modules only. Tests run with `node --test`.
- Tool-dependent unit tests skip when a required tool is absent on the host. Unit tests are hermetic and make no network requests.

### Unit files

`trusttunnel.service`:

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

`trusttunnel-client.service`:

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

### Scriptlets

`trusttunnel`:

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

`trusttunnel-client`:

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

## Tasks

- [x] **Task 1: Packaging trees and static package contracts**
    - **Implements:** FR-008..018, FR-042, FR-045, FR-046, SC-006, SC-014, design §RPM Package Contents, §Repository Layout
    - **Create `scripts/rpm.test.js`**
        - `unit_files` — reads both unit files and asserts their trimmed content equals the unit blocks in Constraints after trimming trailing whitespace.
        - `config_skeletons` — reads `packaging/trusttunnel/root/etc/trusttunnel/vpn.toml`, `packaging/trusttunnel/root/etc/trusttunnel/hosts.toml`, and `packaging/trusttunnel-client/root/etc/trusttunnel/client.toml`. Asserts every non-empty line starts with `#`. Asserts both endpoint skeletons contain the exact substrings `sudo trusttunnel_endpoint --setup-wizard`, `/etc/trusttunnel/`, `credentials.toml`, `rules.toml`, `vpn.toml`, `hosts.toml`, `certificate.pem`, `private_key.pem`, and `group trusttunnel`. Asserts the client skeleton contains the exact substrings `sudo trusttunnel_client --setup-wizard`, `--settings /etc/trusttunnel/client.toml`, and `credentials`.
        - `package_readmes` — reads both package READMEs. Asserts the endpoint README contains `sudo trusttunnel_endpoint --setup-wizard`, `chown root:trusttunnel`, `chmod 0640`, `vpn.toml`, `hosts.toml`, `sudo systemctl enable --now trusttunnel.service`, `userdel`, `groupdel`, and `rm -rf /var/lib/trusttunnel`. Asserts the client README contains `sudo trusttunnel_client --setup-wizard`, `--settings /etc/trusttunnel/client.toml`, `sudo systemctl enable --now trusttunnel-client.service`, and `credential`.
        - `spec_templates` — reads both spec templates. Asserts endpoint and client fields from Constraints, every header macro line and `AutoReqProv: no`, and `@VERSION@` plus `@RELEASE@` placeholders. Asserts a non-empty `%description` section. Asserts `%install` contains `install -D -m 0755 %{_sourcedir}/<binary> %{buildroot}/usr/bin/<binary>`, `install -D -m 0644 %{_sourcedir}/LICENSE %{buildroot}/usr/share/licenses/<package>/LICENSE`, and `cp -a %{_sourcedir}/root/. %{buildroot}/`. Asserts `%defattr(-,root,root,-)` and each `%files` entry listed below with its path, mode, owner, group, `%config(noreplace)`, `%license`, `%doc`, and `%dir`. Asserts the scriptlet blocks equal the blocks in Constraints after trimming trailing whitespace. Asserts the endpoint scriptlets contain no `userdel`, `groupdel`, or `rm -rf /var/lib/trusttunnel`. Asserts the templates contain no `BuildRequires`, `BuildArch`, `%systemd_`, `systemctl enable`, `systemctl start`, or `systemctl preset`. Asserts the client template has no `%pre` section and no `useradd`, `groupadd`, or `getent`.
    - **Create `packaging/trusttunnel/package.spec.in`**
        - Include the endpoint fields, header macros, `AutoReqProv: no`, empty `%prep` and `%build`, and `%description` body `TrustTunnel endpoint service.`.
        - `%install` lines: `install -D -m 0755 %{_sourcedir}/trusttunnel_endpoint %{buildroot}/usr/bin/trusttunnel_endpoint`; `install -D -m 0644 %{_sourcedir}/LICENSE %{buildroot}/usr/share/licenses/trusttunnel/LICENSE`; `cp -a %{_sourcedir}/root/. %{buildroot}/`.
        - `%files` lines in order: `%defattr(-,root,root,-)`; `%attr(0755,root,root) /usr/bin/trusttunnel_endpoint`; `%attr(0644,root,root) /usr/lib/systemd/system/trusttunnel.service`; `%dir %attr(0755,root,root) /etc/trusttunnel`; `%config(noreplace) %attr(0640,root,trusttunnel) /etc/trusttunnel/vpn.toml`; `%config(noreplace) %attr(0640,root,trusttunnel) /etc/trusttunnel/hosts.toml`; `%license %attr(0644,root,root) /usr/share/licenses/trusttunnel/LICENSE`; `%doc %attr(0644,root,root) /usr/share/doc/trusttunnel/README.md`.
        - Include the endpoint scriptlet block from Constraints verbatim.
    - **Create `packaging/trusttunnel-client/package.spec.in`**
        - Include the client fields, header macros, `AutoReqProv: no`, empty `%prep` and `%build`, and `%description` body `TrustTunnel VPN client.`.
        - `%install` lines: `install -D -m 0755 %{_sourcedir}/trusttunnel_client %{buildroot}/usr/bin/trusttunnel_client`; `install -D -m 0644 %{_sourcedir}/LICENSE %{buildroot}/usr/share/licenses/trusttunnel-client/LICENSE`; `cp -a %{_sourcedir}/root/. %{buildroot}/`.
        - `%files` lines in order: `%defattr(-,root,root,-)`; `%attr(0755,root,root) /usr/bin/trusttunnel_client`; `%attr(0644,root,root) /usr/lib/systemd/system/trusttunnel-client.service`; `%dir %attr(0755,root,root) /etc/trusttunnel`; `%config(noreplace) %attr(0600,root,root) /etc/trusttunnel/client.toml`; `%license %attr(0644,root,root) /usr/share/licenses/trusttunnel-client/LICENSE`; `%doc %attr(0644,root,root) /usr/share/doc/trusttunnel-client/README.md`.
        - Include the client scriptlet block from Constraints verbatim.
    - **Create the unit files**
        - Write the two unit blocks from Constraints at their packaging paths.
    - **Create the config skeletons**
        - Write comment-only endpoint skeletons naming `sudo trusttunnel_endpoint --setup-wizard`, suggested files `credentials.toml`, `rules.toml`, `vpn.toml`, `hosts.toml`, `certificate.pem`, and `private_key.pem` under `/etc/trusttunnel/`, and the phrase `group trusttunnel` for readability.
        - Write a comment-only client skeleton naming `sudo trusttunnel_client --setup-wizard --settings /etc/trusttunnel/client.toml` and the warning that generated configs can contain `credentials`.
    - **Create the package READMEs**
        - Endpoint README covers setup with `sudo trusttunnel_endpoint --setup-wizard`, permission fix with `sudo chown root:trusttunnel /etc/trusttunnel/vpn.toml /etc/trusttunnel/hosts.toml` and `sudo chmod 0640 /etc/trusttunnel/vpn.toml /etc/trusttunnel/hosts.toml`, enabling and starting with `sudo systemctl enable --now trusttunnel.service`, erase behavior, and manual cleanup with `sudo userdel trusttunnel`, `sudo groupdel trusttunnel`, and `sudo rm -rf /var/lib/trusttunnel`.
        - Client README covers setup with `sudo trusttunnel_client --setup-wizard --settings /etc/trusttunnel/client.toml`, the credential warning, the `0600 root:root` config mode, and enabling and starting with `sudo systemctl enable --now trusttunnel-client.service`.
    - **Verify:** `node --test scripts/rpm.test.js`

- [x] **Task 2: Tools image stage**
    - **Implements:** FR-001, FR-002, FR-042, design §Dockerfile (tools target), §Assumptions And Constraints (tools container)
    - **Modify `scripts/rpm.test.js`**
        - `tools_image_definition` — reads `Dockerfile` and asserts a `FROM almalinux:8@sha256:<64 lowercase hex digits> AS tools` line. Extracts the tools `RUN` instruction and asserts it contains every package name `ca-certificates`, `rpm-build`, `rpm-sign`, `createrepo_c`, `gnupg2`, `tar`, `gzip`, and `nodejs`. Asserts the `RUN` text contains `dnf module enable -y nodejs:18` and `dnf install -y nodejs`, with the module-enable substring before the `nodejs` install substring.
    - **Create `Dockerfile`**
        - Resolve the current `almalinux:8` digest with `docker buildx imagetools inspect almalinux:8` and use `FROM almalinux:8@sha256:<digest> AS tools`.
        - Use one `RUN` that runs `dnf install -y ca-certificates rpm-build rpm-sign createrepo_c gnupg2 tar gzip`, then `dnf module enable -y nodejs:18`, then `dnf install -y nodejs`, then `dnf clean all`.
    - **Verify:** `docker build --target tools -t trusttunnel-rpm-tools . && docker run --rm -v "$PWD:/work" -w /work trusttunnel-rpm-tools node --test scripts/rpm.test.js`

- [x] **Task 3: Spec rendering**
    - **Implements:** FR-042, design §`scripts/rpm.js`, §RPM Package Contents (Shared Packaging Rules)
    - **Modify `scripts/rpm.test.js`**
        - `render_spec` — imports `renderSpec`. For `trusttunnel` with version `1.3.1` and release `1`, and `trusttunnel-client` with version `1.3.0` and release `2`, asserts `renderSpec` returns the package template with `@VERSION@` and `@RELEASE@` replaced, contains the rendered `Version:` and `Release:` lines, and contains no remaining `@VERSION@` or `@RELEASE@`.
    - **Create `scripts/rpm.js`**
        - Export `renderSpec(pkg, version, release) -> string`. Resolve `pkg.spec` from the repository root derived from the module URL, read the template as UTF-8, replace every `@VERSION@` with `version` and every `@RELEASE@` with `String(release)`, and return the result without writing a file.
    - **Verify:** `node --test scripts/rpm.test.js` and `npm test`

- [x] **Task 4: Package build**
    - **Implements:** FR-001, FR-002, FR-042, design §`scripts/rpm.js`, §RPM Package Contents (Shared Packaging Rules)
    - **Modify `scripts/rpm.test.js`**
        - Add a shared tool fixture helper. When `rpmbuild`, `rpmsign`, `rpm`, and `gpg` are all on `PATH`, it creates a temporary workspace with a fake binary file and a license file, and builds all four packages (`trusttunnel` version `1.3.1` and `trusttunnel-client` version `1.3.0`, release `1`, arches `x86_64` and `aarch64`) with `buildRpm`, using one work directory per package and arch under the workspace and `rootDir` `packaging/trusttunnel/root` for `trusttunnel` and `packaging/trusttunnel-client/root` for `trusttunnel-client`. It records each result with its work directory. It removes the workspace in `after`.
        - `build_rpm_packages` — skips when the RPM tools are absent. For every fixture package and arch, asserts the returned path equals `join(workDir, 'RPMS', arch, rpmFileName(pkg, version, release, arch))`, exists, and `rpm -qp --queryformat '%{NAME}\t%{VERSION}\t%{RELEASE}\t%{ARCH}'` reports the expected name, version, release, and arch.
        - `build_rpm_failure_message` — skips when the RPM tools are absent. Calls `buildRpm` with an empty temporary `rootDir` so `%files` misses packaged files. Asserts the error message includes the package name, arch, and `rpmbuild`.
        - `build_rpm_missing_input` — skips when the RPM tools are absent. Calls `buildRpm` with a nonexistent `binaryPath`. Asserts the error message includes the package name, arch, and `stage`.
    - **Modify `scripts/rpm.js`**
        - Export `buildRpm({ pkg, version, release, arch, binaryPath, licensePath, rootDir, workDir }) -> string`.
        - Create the rpmbuild topdir subdirectories `BUILD`, `BUILDROOT`, `RPMS`, `SOURCES`, `SPECS`, and `SRPMS` under `workDir`.
        - Stage the binary at `SOURCES/<pkg.binary>`, `LICENSE` at `SOURCES/LICENSE`, the contents of `rootDir` at `SOURCES/root/`, and the rendered spec at `SPECS/<pkg.name>.spec`.
        - Run `rpmbuild -bb --nodeps --target <arch> --define "_topdir <workDir>" <specPath>` and inherit the environment. A nonzero exit throws an error whose message includes the package, arch, check name `rpmbuild`, and output snippet. A missing input or failed staging throws with check name `stage`.
        - The expected package path is `join(workDir, 'RPMS', arch, rpmFileName(pkg, version, release, arch))`. Throw with check name `output` when it is missing. Return the package path.
    - **Verify:** `docker run --rm -v "$PWD:/work" -w /work trusttunnel-rpm-tools node --test scripts/rpm.test.js`

- [x] **Task 5: Package signing and signature verification**
    - **Implements:** FR-043 (package signing), FR-044 (signature verification), design §`scripts/rpm.js`, §Signing And Site Verification (package signing and `rpm --checksig`), §RPM Package Contents
    - **Modify `scripts/rpm.test.js`**
        - Extend the shared fixture helper. When the RPM tools are present, generate one ephemeral RSA 4096-bit sign-only key without passphrase in a temporary `GNUPGHOME` with mode `0700` using `gpg --batch --passphrase '' --quick-generate-key`, read its fingerprint from `gpg --with-colons --list-keys`, and export its armored public key to a file in the workspace. Remove the key directory in `after`.
        - `sign_rpm_adds_verifiable_signature` — skips when the RPM tools are absent. Copies a fixture package, asserts `verifyRpmSignature(copy, publicKeyPath)` throws before signing, sets `GNUPGHOME` to the fixture key home for the call and restores it in `finally`, calls `signRpm(copy, fingerprint)`, and asserts `verifyRpmSignature(copy, publicKeyPath)` succeeds.
        - `verify_rpm_signature_rejects_unsigned_package` — skips when the RPM tools are absent. Calls `verifyRpmSignature` on an unsigned fixture package copy with the fixture public key and asserts the error message includes the file name and `signature`.
        - `verify_rpm_signature_rejects_wrong_key` — skips when the RPM tools are absent. Signs a fixture package copy with the fixture key (sets `GNUPGHOME` to the fixture key home for the `signRpm` call and restores it in `finally`) and calls `verifyRpmSignature` with `pgp/upstream-release.asc`. Asserts the error message includes the file name and `signature`.
        - `sign_rpm_failure_message` — skips when the RPM tools are absent. Sets `GNUPGHOME` to the fixture key home for the `signRpm` call and restores it in `finally`. Calls `signRpm` on a fixture package copy with key id `0000000000000000000000000000000000000000` and asserts the error message includes the file name and `rpmsign`.
    - **Modify `scripts/rpm.js`**
        - Export `signRpm(rpmPath, keyId) -> void`. Run `rpmsign --addsign --define "_gpg_name <keyId>" <rpmPath>` and inherit the environment. A nonzero exit throws an error whose message includes the file path, package name and arch when present in the file name, and check name `rpmsign`.
        - Export `verifyRpmSignature(rpmPath, publicKeyPath) -> void`. Create a temporary directory, run `rpm --dbpath <dir> --initdb`, `rpm --dbpath <dir> --import <publicKeyPath>`, and `rpm --dbpath <dir> --define "_pkgverify_level signature" --checksig <rpmPath>`. Throw an error whose message includes the file path, package name and arch when present in the file name, and check name `signature` when the exit is nonzero, the output contains `NOT OK`, `BAD`, or `NOKEY`, or the output does not contain `signatures OK`. Remove the temporary directory in `finally`.
    - **Verify:** `docker run --rm -v "$PWD:/work" -w /work trusttunnel-rpm-tools node --test scripts/rpm.test.js`

- [x] **Task 6: Package inspection**
    - **Implements:** FR-044, FR-010, FR-011, FR-014, FR-046, design §`scripts/rpm.js`, §RPM Package Contents
    - **Modify `scripts/rpm.test.js`**
        - `inspect_rpm_packages` — skips when the RPM tools are absent. For every fixture package and arch, calls `inspectRpm` and asserts the returned `name`, `version`, `release`, and `arch` equal `{ name: pkg.name, version, release: 1, arch }` fixture values. All checks pass for both packages and both arches.
        - `inspect_rpm_rejects_wrong_license` — skips when the RPM tools are absent. Creates a temporary rpmbuild topdir, stages the fixture binary at `SOURCES/trusttunnel_endpoint`, the fixture license at `SOURCES/LICENSE`, and `packaging/trusttunnel/root` at `SOURCES/root/`, writes a temporary spec for name `trusttunnel`, version `1.3.1`, release `1` with `Summary`, `%description`, and `License: MIT` at `SPECS/trusttunnel.spec` whose `%install` copies the staged binary, license, and packaging root into `%{buildroot}` and whose `%files` lists them, and runs `rpmbuild -bb --nodeps --target x86_64 --define "_topdir <dir>"`. Asserts `inspectRpm` throws an error whose message includes `trusttunnel`, `x86_64`, and `license`, and removes the temporary topdir in `finally`.
        - `inspect_rpm_rejects_wrong_compressor` — skips when the RPM tools are absent. Creates a temporary rpmbuild topdir, stages the fixture binary at `SOURCES/trusttunnel_endpoint`, the fixture license at `SOURCES/LICENSE`, and `packaging/trusttunnel/root` at `SOURCES/root/`, writes the rendered endpoint spec with `%global _binary_payload w2.xzdio` replaced by `%global _binary_payload w9.gzdio` at `SPECS/trusttunnel.spec`, and runs `rpmbuild -bb --nodeps --target x86_64 --define "_topdir <dir>"`. Asserts `inspectRpm` throws an error whose message includes `trusttunnel`, `x86_64`, and `compressor`, and removes the temporary topdir in `finally`.
        - `inspect_rpm_rejects_mismatches` — skips when the RPM tools are absent. Uses a helper that stages the fixture binary at `SOURCES/trusttunnel_endpoint`, the fixture license at `SOURCES/LICENSE`, and `packaging/trusttunnel/root` at `SOURCES/root/` in a temporary rpmbuild topdir, writes a modified rendered endpoint spec at `SPECS/trusttunnel.spec`, runs `rpmbuild -bb --nodeps --target x86_64 --define "_topdir <dir>"`, calls `inspectRpm` on the output, and removes the topdir in `finally`. Runs table-driven cases, each asserting the error message includes `trusttunnel`, `x86_64`, and the expected check name: wrong modes changes `%attr(0755,root,root) /usr/bin/trusttunnel_endpoint` to `%attr(0750,root,root) /usr/bin/trusttunnel_endpoint` (`modes`); wrong config flags removes `%config(noreplace) ` from the `/etc/trusttunnel/vpn.toml` `%files` line (`config`); wrong requires removes `Requires(pre): shadow-utils` (`requires`); wrong recommends adds `Recommends: systemd-resolved` (`recommends`); wrong scriptlets replaces `chmod 0640 "$f"` with `chmod 0644 "$f"` in `%post` (`scriptlets`); wrong summary changes the `Summary:` line (`summary`); wrong URL changes the `URL:` line (`url`); wrong packager changes the `Packager:` line (`packager`); wrong group changes the `Group:` line (`group`).
        - `package_format_is_version_four` — skips when the RPM tools are absent. Queries a fixture package with `rpm -qp --queryformat '%{RPMFORMAT}'`. When the query fails or prints an empty value (rpm 4.14), skips the format assertions. When `RPMFORMAT` is reported, asserts the value is `4`, calls `inspectRpm` on the fixture package and asserts it succeeds with returned `format` `4`. Also builds a temporary endpoint package from the rendered endpoint spec with `%global _rpmformat 4` replaced by `%global _rpmformat 6`, staging the fixture binary at `SOURCES/trusttunnel_endpoint`, the fixture license at `SOURCES/LICENSE`, and `packaging/trusttunnel/root` at `SOURCES/root/` in a temporary rpmbuild topdir, and removing the topdir in `finally`; asserts `inspectRpm` rejects it with an error including `trusttunnel`, `x86_64`, and `format`. This negative case runs only when `RPMFORMAT` is reported, on the rpm 6 test image.
    - **Modify `scripts/rpm.js`**
        - Export `inspectRpm(rpmPath) -> { name: string, version: string, release: number, arch: string, format: number | null }`.
        - Query the package with `rpm -qp --queryformat` using `NAME`, `VERSION`, `RELEASE`, `ARCH`, `LICENSE`, `SUMMARY`, `URL`, `PACKAGER`, `GROUP`, and `PAYLOADCOMPRESSOR`; file records with `FILENAMES`, `FILEMODES:octal`, `FILEUSERNAME`, `FILEGROUPNAME`, and `FILEFLAGS`; requirements with `REQUIREFLAGS` and `REQUIRENAME`; recommends with `RECOMMENDNAME`; and scriptlets with `PREIN`, `POSTIN`, `PREUN`, and `POSTUN`. Keep `RPMFORMAT` out of the main query: issue `rpm -qp --queryformat '%{RPMFORMAT}'` as a separate invocation and treat failure or empty output as not reported. Normalize `(none)` string-tag output to `''`, so the client's missing `PREIN` is `''`.
        - Validate in order: package identification from `NAME` in `packages`; package file name parsed with `parseOwnAssetName(basename(rpmPath), pkg)` from `scripts/packages.js` with a match required; metadata fields where name equals the manifest name, version matches the parsed file name version and `^\d+\.\d+\.\d+$`, release matches the parsed file name release and `^\d+$` with a value of at least `1`, arch equals the parsed file name arch and is in `pkg.arches`, license equals `pkg.license`, summary equals `pkg.summary`, URL equals `pkg.homepage`, packager equals `TrustTunnel <devteam@adguard.com>`, and group equals `Unspecified`; requirements and recommends derived from the manifest `requires` and `recommends` lines, ignoring entries whose `REQUIREFLAGS & 256` is set (`RPMSENSE_INTERP`, such as `/bin/sh`) and `rpmlib(...)` entries, then checking `Requires(pre)` through the `512` requirement flag bit on the remaining entries; file records match the contents table in Constraints by path, permission bits, user, group, directory status for `/etc/trusttunnel`, and config plus noreplace flag bits `1` and `16`. Check file paths with check name `files`, permission bits with check name `modes`, and config plus noreplace flag bits with check name `config`. Check `/etc/trusttunnel` as a directory by comparing `parseInt(value, 8) === 0o40755` (mode check `0o755`), because `%{FILEMODES:octal}` on rpm 4.14 returns `40755` and `%dir` is not a `FILEFLAGS` bit. Scriptlets match the corresponding section bodies from Constraints, excluding the `%pre`, `%post`, `%preun`, and `%postun` section markers, after trimming trailing whitespace, with an empty `PREIN` for the client. Payload compressor equals `xz`; package format equals `4` when reported.
        - Return `{ name, version, release: Number(release), arch, format: formatValue === null ? null : Number(formatValue) }`, where `formatValue` is the reported `RPMFORMAT` or `null` when not reported. Use check names `name`, `version`, `release`, `arch`, `license`, `summary`, `url`, `packager`, `group`, `requires`, `recommends`, `files`, `modes`, `config`, `scriptlets`, `compressor`, and `format`. Each error message is `<package> <arch> <check>: <detail>` where `<package>` falls back to the package file basename and `<arch>` falls back to `unknown` when the header or name cannot provide them.
    - **Verify:** `docker run --rm -v "$PWD:/work" -w /work trusttunnel-rpm-tools node --test scripts/rpm.test.js` and `npm test`

## Deviations

- Task 4 test fixture passes `rootDir` as an absolute path resolved from the
  repository root instead of a bare relative path, so the fixture works
  regardless of the test runner's working directory.
