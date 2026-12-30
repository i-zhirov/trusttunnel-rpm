import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packages, rpmFileName } from './packages.js';
import {
  buildRpm,
  inspectRpm,
  renderSpec,
  signRpm,
  verifyRpmSignature,
} from './rpm.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

function toolAvailable(tool) {
  return spawnSync('sh', ['-c', `command -v ${tool} >/dev/null 2>&1`]).status === 0;
}

const hasRpmTools = ['rpmbuild', 'rpmsign', 'rpm', 'gpg'].every(toolAvailable);

const fixturePackages = [
  { name: 'trusttunnel', version: '1.3.1', rootDir: 'packaging/trusttunnel/root' },
  {
    name: 'trusttunnel-client',
    version: '1.3.0',
    rootDir: 'packaging/trusttunnel-client/root',
  },
];

const fixtureArches = ['x86_64', 'aarch64'];

const fixture = {
  workspace: null,
  binaryPath: null,
  licensePath: null,
  packages: [],
  gnupgHome: null,
  fingerprint: null,
  publicKeyPath: null,
};

function setupFixture() {
  if (fixture.workspace) {
    return fixture;
  }
  fixture.workspace = mkdtempSync(join(tmpdir(), 'trusttunnel-rpm-test-'));
  fixture.binaryPath = join(fixture.workspace, 'fake-binary');
  writeFileSync(fixture.binaryPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fixture.licensePath = join(fixture.workspace, 'LICENSE');
  writeFileSync(fixture.licensePath, 'Apache License 2.0\n');

  for (const candidate of fixturePackages) {
    const pkg = packages.find((entry) => entry.name === candidate.name);
    assert.ok(pkg, `missing package ${candidate.name}`);
    for (const arch of fixtureArches) {
      const workDir = join(fixture.workspace, pkg.name, arch);
      const rootDir = join(root, candidate.rootDir);
      const rpmPath = buildRpm({
        pkg,
        version: candidate.version,
        release: 1,
        arch,
        binaryPath: fixture.binaryPath,
        licensePath: fixture.licensePath,
        rootDir,
        workDir,
      });
      fixture.packages.push({
        pkg,
        version: candidate.version,
        release: 1,
        arch,
        workDir,
        rpmPath,
      });
    }
  }

  fixture.gnupgHome = mkdtempSync(join(tmpdir(), 'trusttunnel-rpm-gnupg-'));
  chmodSync(fixture.gnupgHome, 0o700);
  const gpgEnv = { ...process.env, GNUPGHOME: fixture.gnupgHome };

  const generated = spawnSync(
    'gpg',
    [
      '--batch',
      '--passphrase',
      '',
      '--quick-generate-key',
      'TrustTunnel Test <test@example.invalid>',
      'rsa4096',
      'sign',
      '0',
    ],
    { encoding: 'utf8', env: gpgEnv },
  );
  assert.equal(
    generated.status,
    0,
    `gpg key generation failed: ${generated.stderr ?? ''}`,
  );

  const listed = spawnSync('gpg', ['--batch', '--with-colons', '--list-keys'], {
    encoding: 'utf8',
    env: gpgEnv,
  });
  assert.equal(listed.status, 0, `gpg key listing failed: ${listed.stderr ?? ''}`);
  const fingerprintLine = (listed.stdout ?? '')
    .split(/\r?\n/)
    .find((line) => line.startsWith('fpr:'));
  assert.ok(fingerprintLine, 'gpg key listing missing fingerprint');
  fixture.fingerprint = fingerprintLine.split(':')[9];

  const exported = spawnSync(
    'gpg',
    ['--batch', '--armor', '--export', fixture.fingerprint],
    { encoding: 'utf8', env: gpgEnv },
  );
  assert.equal(
    exported.status,
    0,
    `gpg public key export failed: ${exported.stderr ?? ''}`,
  );
  fixture.publicKeyPath = join(fixture.workspace, 'trusttunnel-test-key.asc');
  writeFileSync(fixture.publicKeyPath, exported.stdout);
  return fixture;
}

after(() => {
  if (fixture.workspace) {
    rmSync(fixture.workspace, { recursive: true, force: true });
  }
  if (fixture.gnupgHome) {
    rmSync(fixture.gnupgHome, { recursive: true, force: true });
  }
});

function withGnupgHome(callback) {
  const previous = process.env.GNUPGHOME;
  process.env.GNUPGHOME = fixture.gnupgHome;
  try {
    return callback();
  } finally {
    if (previous === undefined) {
      delete process.env.GNUPGHOME;
    } else {
      process.env.GNUPGHOME = previous;
    }
  }
}

function copyFixturePackage(entry, label) {
  const directory = mkdtempSync(join(fixture.workspace, `${label}-`));
  const copyPath = join(directory, basename(entry.rpmPath));
  cpSync(entry.rpmPath, copyPath);
  return copyPath;
}

function read(relativePath) {
  return readFileSync(join(root, relativePath), 'utf8');
}

function normalize(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .trim();
}

function nonEmptyLines(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

const endpointUnit = String.raw`[Unit]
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
WantedBy=multi-user.target`;

const clientUnit = String.raw`[Unit]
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
WantedBy=multi-user.target`;

const endpointScriptlets = String.raw`%pre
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
fi`;

const clientScriptlets = String.raw`%post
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
fi`;

const headerLines = [
  '%global _rpmformat 4',
  '%global _binary_payload w2.xzdio',
  '%global debug_package %{nil}',
  '%global _enable_debug_packages 0',
  '%global _build_id_links none',
  '%global __os_install_post %{nil}',
  '%global __arch_install_post %{nil}',
  'AutoReqProv: no',
];

const endpointFields = [
  'Name: trusttunnel',
  'Version: @VERSION@',
  'Release: @RELEASE@',
  'Summary: TrustTunnel endpoint',
  'License: Apache-2.0',
  'URL: https://github.com/TrustTunnel/TrustTunnel',
  'Packager: TrustTunnel <devteam@adguard.com>',
  'Group: Unspecified',
  'Requires(pre): shadow-utils',
];

const clientFields = [
  'Name: trusttunnel-client',
  'Version: @VERSION@',
  'Release: @RELEASE@',
  'Summary: TrustTunnel VPN client',
  'License: Apache-2.0',
  'URL: https://github.com/TrustTunnel/TrustTunnelClient',
  'Packager: TrustTunnel <devteam@adguard.com>',
  'Group: Unspecified',
  'Requires: ca-certificates, iproute',
  'Recommends: systemd-resolved',
];

const endpointFiles = [
  '%defattr(-,root,root,-)',
  '%attr(0755,root,root) /usr/bin/trusttunnel_endpoint',
  '%attr(0644,root,root) /usr/lib/systemd/system/trusttunnel.service',
  '%dir %attr(0755,root,root) /etc/trusttunnel',
  '%config(noreplace) %attr(0640,root,trusttunnel) /etc/trusttunnel/vpn.toml',
  '%config(noreplace) %attr(0640,root,trusttunnel) /etc/trusttunnel/hosts.toml',
  '%license %attr(0644,root,root) /usr/share/licenses/trusttunnel/LICENSE',
  '%doc %attr(0644,root,root) /usr/share/doc/trusttunnel/README.md',
];

const clientFiles = [
  '%defattr(-,root,root,-)',
  '%attr(0755,root,root) /usr/bin/trusttunnel_client',
  '%attr(0644,root,root) /usr/lib/systemd/system/trusttunnel-client.service',
  '%dir %attr(0755,root,root) /etc/trusttunnel',
  '%config(noreplace) %attr(0600,root,root) /etc/trusttunnel/client.toml',
  '%license %attr(0644,root,root) /usr/share/licenses/trusttunnel-client/LICENSE',
  '%doc %attr(0644,root,root) /usr/share/doc/trusttunnel-client/README.md',
];

function parseSections(spec) {
  const sectionNames = new Set([
    'description',
    'prep',
    'build',
    'install',
    'files',
    'pre',
    'post',
    'preun',
    'postun',
  ]);
  const sections = {};
  let current = null;
  for (const line of spec.split(/\r?\n/)) {
    const match = /^%([a-z]+)\s*$/.exec(line);
    if (match && sectionNames.has(match[1])) {
      current = match[1];
      sections[current] = [];
    } else if (current !== null) {
      sections[current].push(line);
    }
  }
  for (const [key, lines] of Object.entries(sections)) {
    sections[key] = lines.join('\n');
  }
  return sections;
}

function extractScriptlets(spec) {
  const match = /^%(pre|post|preun|postun)\s*$/m.exec(spec);
  assert.ok(match, 'missing scriptlet block');
  return spec.slice(match.index);
}

test('unit_files', () => {
  assert.equal(
    normalize(
      read('packaging/trusttunnel/root/usr/lib/systemd/system/trusttunnel.service'),
    ),
    normalize(endpointUnit),
  );
  assert.equal(
    normalize(
      read(
        'packaging/trusttunnel-client/root/usr/lib/systemd/system/trusttunnel-client.service',
      ),
    ),
    normalize(clientUnit),
  );
});

test('config_skeletons', () => {
  const endpointNeedles = [
    'sudo trusttunnel_endpoint --setup-wizard',
    '/etc/trusttunnel/',
    'credentials.toml',
    'rules.toml',
    'vpn.toml',
    'hosts.toml',
    'certificate.pem',
    'private_key.pem',
    'group trusttunnel',
  ];

  for (const relativePath of [
    'packaging/trusttunnel/root/etc/trusttunnel/vpn.toml',
    'packaging/trusttunnel/root/etc/trusttunnel/hosts.toml',
  ]) {
    const text = read(relativePath);
    for (const line of text.split(/\r?\n/)) {
      if (line.trim().length > 0) {
        assert.ok(line.startsWith('#'), `expected comment line in ${relativePath}: ${line}`);
      }
    }
    for (const needle of endpointNeedles) {
      assert.ok(text.includes(needle), `${relativePath} missing ${needle}`);
    }
  }

  const clientText = read('packaging/trusttunnel-client/root/etc/trusttunnel/client.toml');
  for (const line of clientText.split(/\r?\n/)) {
    if (line.trim().length > 0) {
      assert.ok(line.startsWith('#'), `expected comment line in client.toml: ${line}`);
    }
  }
  for (const needle of [
    'sudo trusttunnel_client --setup-wizard',
    '--settings /etc/trusttunnel/client.toml',
    'credentials',
  ]) {
    assert.ok(clientText.includes(needle), `client.toml missing ${needle}`);
  }
});

test('package_readmes', () => {
  const endpointReadme = read(
    'packaging/trusttunnel/root/usr/share/doc/trusttunnel/README.md',
  );
  for (const needle of [
    'sudo trusttunnel_endpoint --setup-wizard',
    'chown root:trusttunnel',
    'chmod 0640',
    'vpn.toml',
    'hosts.toml',
    'sudo systemctl enable --now trusttunnel.service',
    'userdel',
    'groupdel',
    'rm -rf /var/lib/trusttunnel',
  ]) {
    assert.ok(endpointReadme.includes(needle), `endpoint README missing ${needle}`);
  }

  const clientReadme = read(
    'packaging/trusttunnel-client/root/usr/share/doc/trusttunnel-client/README.md',
  );
  for (const needle of [
    'sudo trusttunnel_client --setup-wizard',
    '--settings /etc/trusttunnel/client.toml',
    'sudo systemctl enable --now trusttunnel-client.service',
    'credential',
  ]) {
    assert.ok(clientReadme.includes(needle), `client README missing ${needle}`);
  }
});

test('spec_templates', () => {
  const endpointSpec = read('packaging/trusttunnel/package.spec.in');
  const clientSpec = read('packaging/trusttunnel-client/package.spec.in');

  for (const [name, spec, fields, files, scriptlets, binary, pkgName] of [
    [
      'trusttunnel',
      endpointSpec,
      endpointFields,
      endpointFiles,
      endpointScriptlets,
      'trusttunnel_endpoint',
      'trusttunnel',
    ],
    [
      'trusttunnel-client',
      clientSpec,
      clientFields,
      clientFiles,
      clientScriptlets,
      'trusttunnel_client',
      'trusttunnel-client',
    ],
  ]) {
    const lines = nonEmptyLines(spec);
    for (const line of headerLines) {
      assert.ok(lines.includes(line), `${name} spec missing header line: ${line}`);
    }
    for (const field of fields) {
      assert.ok(lines.includes(field), `${name} spec missing field: ${field}`);
    }

    const sections = parseSections(spec);
    assert.ok(
      sections.description && sections.description.trim().length > 0,
      `${name} spec missing %description body`,
    );

    const installLines = nonEmptyLines(sections.install ?? '');
    assert.ok(
      installLines.includes(
        `install -D -m 0755 %{_sourcedir}/${binary} %{buildroot}/usr/bin/${binary}`,
      ),
      `${name} spec missing binary install line`,
    );
    assert.ok(
      installLines.includes(
        `install -D -m 0644 %{_sourcedir}/LICENSE %{buildroot}/usr/share/licenses/${pkgName}/LICENSE`,
      ),
      `${name} spec missing license install line`,
    );
    assert.ok(
      installLines.includes('cp -a %{_sourcedir}/root/. %{buildroot}/'),
      `${name} spec missing root install line`,
    );

    assert.deepEqual(nonEmptyLines(sections.files ?? ''), files);

    assert.equal(
      normalize(extractScriptlets(spec)),
      normalize(scriptlets),
      `${name} scriptlets do not match`,
    );

    for (const forbidden of [
      'BuildRequires',
      'BuildArch',
      '%systemd_',
      'systemctl enable',
      'systemctl start',
      'systemctl preset',
    ]) {
      assert.ok(!spec.includes(forbidden), `${name} spec contains forbidden ${forbidden}`);
    }
  }

  for (const forbidden of ['userdel', 'groupdel', 'rm -rf /var/lib/trusttunnel']) {
    assert.ok(
      !extractScriptlets(endpointSpec).includes(forbidden),
      `endpoint scriptlets contain forbidden ${forbidden}`,
    );
  }

  assert.equal(/^%pre\s*$/m.test(clientSpec), false, 'client spec has a %pre section');
  for (const forbidden of ['useradd', 'groupadd', 'getent']) {
    assert.ok(!clientSpec.includes(forbidden), `client spec contains forbidden ${forbidden}`);
  }
});

test('render_spec', () => {
  const independentFragments = {
    trusttunnel: [
      'Summary: TrustTunnel endpoint',
      '%attr(0755,root,root) /usr/bin/trusttunnel_endpoint',
    ],
    'trusttunnel-client': [
      'Summary: TrustTunnel VPN client',
      '%attr(0755,root,root) /usr/bin/trusttunnel_client',
    ],
  };
  for (const [pkgName, version, release, templatePath] of [
    ['trusttunnel', '1.3.1', 1, 'packaging/trusttunnel/package.spec.in'],
    ['trusttunnel-client', '1.3.0', 2, 'packaging/trusttunnel-client/package.spec.in'],
  ]) {
    const pkg = packages.find((candidate) => candidate.name === pkgName);
    assert.ok(pkg, `missing package ${pkgName}`);
    const expected = read(templatePath)
      .replaceAll('@VERSION@', version)
      .replaceAll('@RELEASE@', String(release));
    const rendered = renderSpec(pkg, version, release);
    assert.equal(rendered, expected, `${pkgName} rendered spec does not match template`);
    assert.ok(
      nonEmptyLines(rendered).includes(`Version: ${version}`),
      `${pkgName} rendered spec missing Version: ${version}`,
    );
    assert.ok(
      nonEmptyLines(rendered).includes(`Release: ${release}`),
      `${pkgName} rendered spec missing Release: ${release}`,
    );
    for (const fragment of [`Name: ${pkgName}`, ...independentFragments[pkgName]]) {
      assert.ok(rendered.includes(fragment), `${pkgName} rendered spec missing ${fragment}`);
    }
    assert.ok(!rendered.includes('@VERSION@'), `${pkgName} rendered spec contains @VERSION@`);
    assert.ok(!rendered.includes('@RELEASE@'), `${pkgName} rendered spec contains @RELEASE@`);
  }
});

test('tools_image_definition', () => {
  const dockerfile = read('Dockerfile');
  const lines = dockerfile.split(/\r?\n/).map((line) => line.trim());
  const fromLine = /^FROM almalinux:8@sha256:[0-9a-f]{64} AS tools$/;
  const fromIndex = lines.findIndex((line) => fromLine.test(line));
  assert.ok(fromIndex !== -1, 'Dockerfile missing pinned almalinux:8 tools stage line');

  const stageLines = [];
  for (let i = fromIndex + 1; i < lines.length; i += 1) {
    if (/^FROM\s/.test(lines[i])) break;
    stageLines.push(lines[i]);
  }

  const runInstructions = [];
  let continuation = null;
  for (const line of stageLines) {
    if (continuation !== null) {
      const continuationLine = line.endsWith('\\') ? line.slice(0, -1) : line;
      continuation += ` ${continuationLine.trim()}`;
      if (!line.endsWith('\\')) {
        runInstructions.push(continuation);
        continuation = null;
      }
    } else if (/^RUN\s+/.test(line)) {
      if (line.endsWith('\\')) {
        continuation = line.slice(0, -1).trim();
      } else {
        runInstructions.push(line);
      }
    }
  }
  assert.equal(runInstructions.length, 1, 'tools stage must have exactly one RUN instruction');
  const runText = runInstructions[0];
  const runTokens = runText.split(/\s+/);

  for (const pkg of [
    'ca-certificates',
    'rpm-build',
    'rpm-sign',
    'createrepo_c',
    'gnupg2',
    'tar',
    'gzip',
    'nodejs',
  ]) {
    assert.ok(runTokens.includes(pkg), `tools RUN missing package ${pkg}`);
  }

  const moduleEnable = 'dnf module enable -y nodejs:18';
  const nodejsInstall = 'dnf install -y nodejs';
  const enableIndex = runText.indexOf(moduleEnable);
  const installIndex = runText.indexOf(nodejsInstall);
  assert.ok(enableIndex !== -1, `tools RUN missing ${moduleEnable}`);
  assert.ok(installIndex !== -1, `tools RUN missing ${nodejsInstall}`);
  assert.ok(
    enableIndex < installIndex,
    `${moduleEnable} must come before ${nodejsInstall}`,
  );
});

test('build_rpm_packages', { skip: !hasRpmTools }, () => {
  setupFixture();
  for (const entry of fixture.packages) {
    const expectedPath = join(
      entry.workDir,
      'RPMS',
      entry.arch,
      rpmFileName(entry.pkg, entry.version, entry.release, entry.arch),
    );
    assert.equal(
      entry.rpmPath,
      expectedPath,
      `${entry.pkg.name} ${entry.arch} returned unexpected package path`,
    );
    assert.ok(
      existsSync(expectedPath),
      `${entry.pkg.name} ${entry.arch} package missing at ${expectedPath}`,
    );

    const query = spawnSync(
      'rpm',
      [
        '-qp',
        '--queryformat',
        '%{NAME}\t%{VERSION}\t%{RELEASE}\t%{ARCH}',
        expectedPath,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(query.status, 0, `rpm -qp failed: ${query.stderr}`);
    assert.deepEqual(
      query.stdout.trim().split('\t'),
      [entry.pkg.name, entry.version, String(entry.release), entry.arch],
      `${entry.pkg.name} ${entry.arch} package metadata mismatch`,
    );
  }
});

test('build_rpm_failure_message', { skip: !hasRpmTools }, () => {
  setupFixture();
  const pkg = packages.find((entry) => entry.name === 'trusttunnel');
  const emptyRoot = mkdtempSync(join(fixture.workspace, 'empty-root-'));
  const workDir = join(fixture.workspace, 'failure-root');
  let error = null;
  try {
    buildRpm({
      pkg,
      version: '1.3.1',
      release: 1,
      arch: 'x86_64',
      binaryPath: fixture.binaryPath,
      licensePath: fixture.licensePath,
      rootDir: emptyRoot,
      workDir,
    });
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, 'expected buildRpm to throw on missing packaged files');
  const message = String(error.message);
  assert.match(message, /^trusttunnel x86_64 rpmbuild: /);
});

test('build_rpm_missing_input', { skip: !hasRpmTools }, () => {
  setupFixture();
  const pkg = packages.find((entry) => entry.name === 'trusttunnel');
  const workDir = join(fixture.workspace, 'missing-input');
  let error = null;
  try {
    buildRpm({
      pkg,
      version: '1.3.1',
      release: 1,
      arch: 'x86_64',
      binaryPath: join(fixture.workspace, 'does-not-exist'),
      licensePath: fixture.licensePath,
      rootDir: join(root, 'packaging/trusttunnel/root'),
      workDir,
    });
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, 'expected buildRpm to throw on missing binary input');
  const message = String(error.message);
  assert.match(message, /^trusttunnel x86_64 stage: /);
});

function assertThrowsWithMessage(callback, needles) {
  assert.throws(callback, (error) => {
    const message = String(error.message);
    for (const needle of needles) {
      assert.ok(message.includes(needle), `message missing ${needle}: ${message}`);
    }
    return true;
  });
}

test('sign_rpm_adds_verifiable_signature', { skip: !hasRpmTools }, () => {
  setupFixture();
  const copy = copyFixturePackage(fixture.packages[0], 'sign');
  assert.throws(() => verifyRpmSignature(copy, fixture.publicKeyPath));

  withGnupgHome(() => signRpm(copy, fixture.fingerprint));

  assert.doesNotThrow(() => verifyRpmSignature(copy, fixture.publicKeyPath));
});

test('verify_rpm_signature_rejects_unsigned_package', { skip: !hasRpmTools }, () => {
  setupFixture();
  const copy = copyFixturePackage(fixture.packages[0], 'unsigned');
  assertThrowsWithMessage(
    () => verifyRpmSignature(copy, fixture.publicKeyPath),
    [basename(copy), 'signature'],
  );
});

test('verify_rpm_signature_rejects_wrong_key', { skip: !hasRpmTools }, () => {
  setupFixture();
  const copy = copyFixturePackage(fixture.packages[0], 'wrong-key');
  withGnupgHome(() => signRpm(copy, fixture.fingerprint));
  assertThrowsWithMessage(
    () => verifyRpmSignature(copy, join(root, 'pgp/upstream-release.asc')),
    [basename(copy), 'signature'],
  );
});

test('sign_rpm_failure_message', { skip: !hasRpmTools }, () => {
  setupFixture();
  const copy = copyFixturePackage(fixture.packages[0], 'sign-failure');
  assertThrowsWithMessage(
    () =>
      withGnupgHome(() =>
        signRpm(copy, '0000000000000000000000000000000000000000'),
      ),
    [basename(copy), 'rpmsign'],
  );
});

function stageEndpointTopdir(label) {
  const topdir = mkdtempSync(join(fixture.workspace, `${label}-`));
  for (const directory of ['BUILD', 'BUILDROOT', 'RPMS', 'SOURCES', 'SPECS', 'SRPMS']) {
    mkdirSync(join(topdir, directory), { recursive: true });
  }
  cpSync(fixture.binaryPath, join(topdir, 'SOURCES', 'trusttunnel_endpoint'));
  cpSync(fixture.licensePath, join(topdir, 'SOURCES', 'LICENSE'));
  cpSync(
    join(root, 'packaging/trusttunnel/root'),
    join(topdir, 'SOURCES', 'root'),
    { recursive: true },
  );
  return topdir;
}

function buildEndpointFromSpec(topdir, spec) {
  const specPath = join(topdir, 'SPECS', 'trusttunnel.spec');
  writeFileSync(specPath, spec);
  const result = spawnSync(
    'rpmbuild',
    ['-bb', '--nodeps', '--target', 'x86_64', '--define', `_topdir ${topdir}`, specPath],
    { encoding: 'utf8' },
  );
  assert.equal(
    result.status,
    0,
    `rpmbuild failed: ${result.stderr ?? result.stdout ?? ''}`,
  );
  return join(topdir, 'RPMS', 'x86_64', 'trusttunnel-1.3.1-1.x86_64.rpm');
}

test('inspect_rpm_packages', { skip: !hasRpmTools }, () => {
  setupFixture();
  for (const entry of fixture.packages) {
    const info = inspectRpm(entry.rpmPath);
    assert.deepEqual(
      {
        name: info.name,
        version: info.version,
        release: info.release,
        arch: info.arch,
      },
      {
        name: entry.pkg.name,
        version: entry.version,
        release: entry.release,
        arch: entry.arch,
      },
      `${entry.pkg.name} ${entry.arch} inspection metadata mismatch`,
    );
  }
});

test('inspect_rpm_rejects_wrong_license', { skip: !hasRpmTools }, () => {
  setupFixture();
  const pkg = packages.find((entry) => entry.name === 'trusttunnel');
  const topdir = stageEndpointTopdir('wrong-license');
  try {
    const spec = renderSpec(pkg, '1.3.1', 1).replace(
      'License: Apache-2.0',
      'License: MIT',
    );
    const rpmPath = buildEndpointFromSpec(topdir, spec);
    assertThrowsWithMessage(() => inspectRpm(rpmPath), [
      'trusttunnel',
      'x86_64',
      'license',
    ]);
  } finally {
    rmSync(topdir, { recursive: true, force: true });
  }
});

test('inspect_rpm_rejects_wrong_compressor', { skip: !hasRpmTools }, () => {
  setupFixture();
  const pkg = packages.find((entry) => entry.name === 'trusttunnel');
  const topdir = stageEndpointTopdir('wrong-compressor');
  try {
    const spec = renderSpec(pkg, '1.3.1', 1).replace(
      '%global _binary_payload w2.xzdio',
      '%global _binary_payload w9.gzdio',
    );
    const rpmPath = buildEndpointFromSpec(topdir, spec);
    assertThrowsWithMessage(() => inspectRpm(rpmPath), [
      'trusttunnel',
      'x86_64',
      'compressor',
    ]);
  } finally {
    rmSync(topdir, { recursive: true, force: true });
  }
});

test('inspect_rpm_rejects_mismatches', { skip: !hasRpmTools }, () => {
  setupFixture();
  const pkg = packages.find((entry) => entry.name === 'trusttunnel');
  const cases = [
    {
      check: 'modes',
      transform: (spec) =>
        spec.replace(
          '%attr(0755,root,root) /usr/bin/trusttunnel_endpoint',
          '%attr(0750,root,root) /usr/bin/trusttunnel_endpoint',
        ),
    },
    {
      check: 'config',
      transform: (spec) =>
        spec.replace(
          '%config(noreplace) %attr(0640,root,trusttunnel) /etc/trusttunnel/vpn.toml',
          '%attr(0640,root,trusttunnel) /etc/trusttunnel/vpn.toml',
        ),
    },
    {
      check: 'requires',
      transform: (spec) => spec.replace('Requires(pre): shadow-utils\n', ''),
    },
    {
      check: 'recommends',
      transform: (spec) =>
        spec.replace(
          'Requires(pre): shadow-utils\n',
          'Requires(pre): shadow-utils\nRecommends: systemd-resolved\n',
        ),
    },
    {
      check: 'scriptlets',
      transform: (spec) =>
        spec.replace('chmod 0640 "$f"', 'chmod 0644 "$f"'),
    },
    {
      check: 'summary',
      transform: (spec) =>
        spec.replace('Summary: TrustTunnel endpoint', 'Summary: Wrong summary'),
    },
    {
      check: 'url',
      transform: (spec) =>
        spec.replace(
          'URL: https://github.com/TrustTunnel/TrustTunnel',
          'URL: https://example.invalid/wrong',
        ),
    },
    {
      check: 'packager',
      transform: (spec) =>
        spec.replace(
          'Packager: TrustTunnel <devteam@adguard.com>',
          'Packager: Wrong Packager <wrong@example.invalid>',
        ),
    },
    {
      check: 'group',
      transform: (spec) => spec.replace('Group: Unspecified', 'Group: WrongGroup'),
    },
  ];

  for (const { check, transform } of cases) {
    const topdir = stageEndpointTopdir(`mismatch-${check}`);
    try {
      const spec = transform(renderSpec(pkg, '1.3.1', 1));
      const rpmPath = buildEndpointFromSpec(topdir, spec);
      let error = null;
      try {
        inspectRpm(rpmPath);
      } catch (caught) {
        error = caught;
      }
      assert.ok(error, `expected inspectRpm to reject ${check}`);
      const message = String(error.message);
      assert.ok(
        message.startsWith(`trusttunnel x86_64 ${check}: `),
        `message must start with the check prefix: ${message}`,
      );
    } finally {
      rmSync(topdir, { recursive: true, force: true });
    }
  }
});

test('package_format_is_version_four', { skip: !hasRpmTools }, (t) => {
  setupFixture();
  const entry = fixture.packages[0];
  const query = spawnSync(
    'rpm',
    ['-qp', '--queryformat', '%{RPMFORMAT}', entry.rpmPath],
    { encoding: 'utf8' },
  );
  const formatValue = query.status === 0 ? (query.stdout ?? '').trim() : '';
  if (!formatValue) {
    t.skip('RPMFORMAT is not reported by this rpm version');
    return;
  }

  assert.equal(formatValue, '4');
  const info = inspectRpm(entry.rpmPath);
  assert.equal(info.format, 4);

  const pkg = packages.find((candidate) => candidate.name === 'trusttunnel');
  const topdir = stageEndpointTopdir('format-six');
  try {
    const spec = renderSpec(pkg, '1.3.1', 1).replace(
      '%global _rpmformat 4',
      '%global _rpmformat 6',
    );
    const rpmPath = buildEndpointFromSpec(topdir, spec);
    assertThrowsWithMessage(() => inspectRpm(rpmPath), [
      'trusttunnel',
      'x86_64',
      'format',
    ]);
  } finally {
    rmSync(topdir, { recursive: true, force: true });
  }
});
