import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { keyPath } from './config.js';
import { packages } from './packages.js';
import { buildRpm, verifyRpmSignature } from './rpm.js';
import { assembleSite, renderLandingPage, verifySite } from './site.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

const templatePath = join(root, 'templates', 'index.html');

function toolAvailable(tool) {
  return spawnSync('sh', ['-c', `command -v ${tool} >/dev/null 2>&1`]).status === 0;
}

const assemblyTools = ['rpmbuild', 'createrepo_c', 'gzip'];
const signedSiteTools = ['rpmbuild', 'rpmsign', 'rpm', 'createrepo_c', 'gpg', 'gzip'];
const hasAssemblyTools = assemblyTools.every(toolAvailable);
const hasSignedSiteTools = signedSiteTools.every(toolAvailable);
const hasGzip = toolAvailable('gzip');

const workspace = mkdtempSync(join(tmpdir(), 'trusttunnel-rpm-site-test-'));

const fixture = {
  binaryPath: null,
  licensePath: null,
  gnupgHome: null,
  fingerprint: null,
  counter: 0,
};

function setupBaseFixture() {
  if (!fixture.binaryPath) {
    fixture.binaryPath = join(workspace, 'fake-binary');
    writeFileSync(fixture.binaryPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fixture.licensePath = join(workspace, 'LICENSE');
    writeFileSync(fixture.licensePath, 'Apache License 2.0\n');
  }
  return fixture;
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function nextWorkspaceDir(label) {
  fixture.counter += 1;
  const directory = join(workspace, 'cases', `${label}-${fixture.counter}`);
  mkdirSync(directory, { recursive: true });
  return directory;
}

function buildFixtureRpm({ name, arch = 'x86_64', version, revision = 1 }) {
  setupBaseFixture();
  const pkg = packages.find((candidate) => candidate.name === name);
  assert.ok(pkg, `missing package ${name}`);
  fixture.counter += 1;
  const workDir = join(
    workspace,
    'builds',
    `${name}-${version}-${revision}-${arch}-${fixture.counter}`,
  );
  const rpmPath = buildRpm({
    pkg,
    version,
    release: revision,
    arch,
    binaryPath: fixture.binaryPath,
    licensePath: fixture.licensePath,
    rootDir: join(root, 'packaging', name, 'root'),
    workDir,
  });
  return {
    pkg,
    version,
    revision,
    arch,
    rpmPath,
    assetName: basename(rpmPath),
    digest: sha256File(rpmPath),
  };
}

function setupSigningFixture() {
  setupBaseFixture();
  if (fixture.gnupgHome) {
    return fixture;
  }
  fixture.gnupgHome = mkdtempSync(join(workspace, 'gnupg-'));
  chmodSync(fixture.gnupgHome, 0o700);
  const env = { ...process.env, GNUPGHOME: fixture.gnupgHome };
  const generated = spawnSync(
    'gpg',
    [
      '--batch',
      '--passphrase',
      '',
      '--quick-generate-key',
      'TrustTunnel Site Test <site-test@example.invalid>',
      'rsa4096',
      'sign',
      '0',
    ],
    { encoding: 'utf8', env },
  );
  assert.equal(
    generated.status,
    0,
    `gpg key generation failed: ${generated.stderr ?? ''}`,
  );
  const listed = spawnSync('gpg', ['--batch', '--with-colons', '--list-keys'], {
    encoding: 'utf8',
    env,
  });
  assert.equal(listed.status, 0, `gpg key listing failed: ${listed.stderr ?? ''}`);
  const fingerprintLine = (listed.stdout ?? '')
    .split(/\r?\n/)
    .find((line) => line.startsWith('fpr:'));
  assert.ok(fingerprintLine, 'gpg key listing missing fingerprint');
  fixture.fingerprint = fingerprintLine.split(':')[9].toUpperCase();
  return fixture;
}

function expectedDigestsFor(entries) {
  return Object.fromEntries(
    entries.map((entry) => [entry.assetName, entry.digest]),
  );
}

function withTemporaryGnupg(callback) {
  const home = mkdtempSync(join(workspace, 'gnupg-temp-'));
  chmodSync(home, 0o700);
  const env = { ...process.env, GNUPGHOME: home };
  try {
    return callback(env, home);
  } finally {
    spawnSync('gpgconf', ['--kill', 'all'], { env });
    rmSync(home, { recursive: true, force: true });
  }
}

function listRelativeFiles(directory, base = directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...listRelativeFiles(fullPath, base));
    } else {
      files.push(fullPath.slice(base.length + 1));
    }
  }
  return files;
}

function repomdDataHref(repomdXml, type) {
  const pattern = new RegExp(
    `<data\\b[^>]*type="${type}"[^>]*>[\\s\\S]*?<location\\b[^>]*href="([^"]+)"[^>]*>`,
  );
  return pattern.exec(repomdXml)?.[1] ?? null;
}

function readPrimaryXml(siteDir) {
  const repomdXml = readFileSync(
    join(siteDir, 'repodata', 'repomd.xml'),
    'utf8',
  );
  const href = repomdDataHref(repomdXml, 'primary');
  assert.ok(href, 'repomd.xml missing primary data');
  return gunzipSync(readFileSync(join(siteDir, href))).toString('utf8');
}

function parsePrimaryPackages(primaryXml) {
  const result = [];
  const packagePattern = /<package\b[^>]*type="rpm"[^>]*>([\s\S]*?)<\/package>/g;
  let match;
  while ((match = packagePattern.exec(primaryXml)) !== null) {
    const body = match[1];
    const name = /<name>([^<]*)<\/name>/.exec(body)?.[1] ?? '';
    const arch = /<arch>([^<]*)<\/arch>/.exec(body)?.[1] ?? '';
    const versionTag = /<version\b([^>]*)\/?>/.exec(body)?.[1] ?? '';
    const ver = /\bver="([^"]+)"/.exec(versionTag)?.[1] ?? '';
    const rel = /\brel="([^"]+)"/.exec(versionTag)?.[1] ?? '';
    const checksum =
      /<checksum\b[^>]*>([0-9a-f]{64})<\/checksum>/.exec(body)?.[1] ?? '';
    const sizeTag = /<size\b[^>]*>/.exec(body)?.[0] ?? '';
    const size = Number(/\bpackage="(\d+)"/.exec(sizeTag)?.[1] ?? -1);
    const locationTag = /<location\b[^>]*>/.exec(body)?.[0] ?? '';
    const href = /\bhref="([^"]+)"/.exec(locationTag)?.[1] ?? '';
    result.push({ name, arch, ver, rel, checksum, size, href });
  }
  return result;
}

function createMinimalUnsignedSite(siteDir, overrides = {}) {
  const rpmName = 'trusttunnel-1.3.1-1.x86_64.rpm';
  const rpmPath = join(siteDir, rpmName);
  mkdirSync(join(siteDir, 'repodata'), { recursive: true });
  writeFileSync(rpmPath, 'minimal unsigned rpm content\n');

  const actualChecksum = sha256File(rpmPath);
  const actualSize = statSync(rpmPath).size;
  const fields = {
    name: overrides.name ?? 'trusttunnel',
    version: overrides.version ?? '1.3.1',
    release: overrides.release ?? '1',
    arch: overrides.arch ?? 'x86_64',
    checksum: overrides.checksum ?? actualChecksum,
    size: overrides.size ?? actualSize,
  };

  const primaryXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<metadata xmlns="http://linux.duke.edu/metadata/common" xmlns:rpm="http://linux.duke.edu/metadata/rpm" packages="1">',
    '<package type="rpm">',
    `  <name>${fields.name}</name>`,
    `  <arch>${fields.arch}</arch>`,
    `  <version epoch="0" ver="${fields.version}" rel="${fields.release}"/>`,
    `  <checksum type="sha256" pkgid="YES">${fields.checksum}</checksum>`,
    `  <size package="${fields.size}" installed="${fields.size}" archive="${fields.size}"/>`,
    `  <location href="${rpmName}"/>`,
    '</package>',
    '</metadata>',
    '',
  ].join('\n');
  const primaryPath = join(siteDir, 'repodata', 'primary.xml.gz');
  writeFileSync(primaryPath, gzipSync(Buffer.from(primaryXml)));

  const repomdXml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<repomd xmlns="http://linux.duke.edu/metadata/repo" xmlns:rpm="http://linux.duke.edu/metadata/rpm">',
    '  <data type="primary">',
    `    <checksum type="sha256">${sha256File(primaryPath)}</checksum>`,
    '    <location href="repodata/primary.xml.gz"/>',
    `    <size>${statSync(primaryPath).size}</size>`,
    '  </data>',
    '</repomd>',
    '',
  ].join('\n');
  writeFileSync(join(siteDir, 'repodata', 'repomd.xml'), repomdXml);

  return { rpmName, rpmPath };
}

after(() => {
  if (fixture.gnupgHome) {
    spawnSync('gpgconf', ['--kill', 'all'], {
      env: { ...process.env, GNUPGHOME: fixture.gnupgHome },
    });
  }
  rmSync(workspace, { recursive: true, force: true });
});

const placeholders = [
  '__VERSIONS__',
  '__KEY_URL__',
  '__KEY_FINGERPRINT__',
  '__KEY_INSTALL_PATH__',
  '__REPO_FILE_URL__',
  '__INSTALL_COMMANDS__',
];

function renderWith(overrides = {}) {
  const template = readFileSync(templatePath, 'utf8');
  return renderLandingPage(template, {
    versions: {
      trusttunnel: ['1.3.1-1', '1.3.0-2'],
      'trusttunnel-client': ['1.3.0-1'],
    },
    keyUrl: 'https://example.test/repo/keys/trusttunnel.asc',
    keyInstallPath: '/etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel',
    repoFileUrl: 'https://example.test/repo/trusttunnel.repo',
    repoFileName: 'trusttunnel.repo',
    fingerprint: '0123456789ABCDEF0123456789ABCDEF01234567',
    ...overrides,
  });
}

test('landing_template_placeholders', () => {
  const template = readFileSync(templatePath, 'utf8');
  for (const placeholder of placeholders) {
    assert.ok(template.includes(placeholder), `missing placeholder ${placeholder}`);
  }
  assert.doesNotMatch(template, /<script/i);
  assert.match(template, /<th>Package<\/th>/);
  assert.match(template, /<th>Versions<\/th>/);
  assert.match(template, /<section[^>]*id="install"[^>]*>/);
  assert.match(template, /<pre><code>__INSTALL_COMMANDS__<\/code><\/pre>/);
});

test('render_landing_page', () => {
  const html = renderWith();
  for (const placeholder of placeholders) {
    assert.ok(!html.includes(placeholder), `placeholder ${placeholder} remains`);
  }
  assert.ok(
    html.includes('<tr><td>trusttunnel</td><td>1.3.1-1, 1.3.0-2</td></tr>'),
    'missing trusttunnel row',
  );
  assert.ok(
    html.includes('<tr><td>trusttunnel-client</td><td>1.3.0-1</td></tr>'),
    'missing trusttunnel-client row',
  );
  assert.ok(html.includes('https://example.test/repo/keys/trusttunnel.asc'));
  assert.ok(html.includes('0123456789ABCDEF0123456789ABCDEF01234567'));
  assert.ok(html.includes('/etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel'));
  assert.ok(html.includes('https://example.test/repo/trusttunnel.repo'));

  const noFingerprint = renderWith({ fingerprint: null });
  assert.ok(!noFingerprint.includes('null'));
  assert.ok(noFingerprint.includes('Key fingerprint: <code></code>'));
});

test('render_landing_page_escapes_html', () => {
  const raw = `a<b>c&d"e'f`;
  const escaped = 'a&lt;b&gt;c&amp;d&quot;e&#39;f';
  const html = renderWith({
    versions: { [`pkg${raw}`]: [`1.0.0-1${raw}`] },
    keyUrl: raw,
    keyInstallPath: raw,
    repoFileUrl: raw,
    repoFileName: raw,
    fingerprint: raw,
  });
  for (const placeholder of placeholders) {
    assert.ok(!html.includes(placeholder), `placeholder ${placeholder} remains`);
  }
  assert.ok(html.includes(escaped), 'missing escaped value');
  assert.ok(!html.includes(raw), 'raw special-character value appears');
  assert.ok(!html.includes('<b>'), 'raw markup from a value appears');
  assert.ok(
    html.includes(`<tr><td>pkg${escaped}</td><td>1.0.0-1${escaped}</td></tr>`),
  );
});

test('render_landing_page_install_commands', () => {
  const html = renderWith();
  const match = /<pre><code>([\s\S]*?)<\/code><\/pre>/.exec(html);
  assert.ok(match, 'missing install commands block');
  const commands = match[1];
  assert.ok(
    commands.includes(
      'sudo curl -fsSL https://example.test/repo/keys/trusttunnel.asc -o /etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel',
    ),
    'missing key download command',
  );
  assert.ok(
    commands.includes(
      'sudo curl -fsSL https://example.test/repo/trusttunnel.repo -o /etc/yum.repos.d/trusttunnel.repo',
    ),
    'missing repository file download command',
  );
  assert.ok(
    commands.includes('sudo rpm --import /etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel'),
    'missing key import command',
  );
  assert.ok(commands.includes('sudo dnf makecache'), 'missing makecache command');
  assert.ok(
    commands.includes('sudo dnf install trusttunnel-client trusttunnel'),
    'missing install command',
  );
});

function siteOptions(overrides = {}) {
  return {
    siteDir: null,
    archs: ['x86_64'],
    keyPath: 'keys/trusttunnel.asc',
    templatePath,
    signer: null,
    pagesUrl: 'https://example.test/repo/',
    ...overrides,
  };
}

test('assemble_site_rejects_unknown_asset_name', () => {
  const directory = nextWorkspaceDir('unknown-asset');
  const rpmPath = join(directory, 'trusttunnel-1.3.1-1.armv7hl.rpm');
  writeFileSync(rpmPath, 'fake rpm');
  const siteDir = join(directory, 'site');
  assert.throws(
    () =>
      assembleSite(
        siteOptions({
          rpms: [rpmPath],
          expectedDigests: { [basename(rpmPath)]: sha256File(rpmPath) },
          siteDir,
          archs: ['x86_64', 'aarch64'],
        }),
      ),
    (error) => {
      const message = String(error.message);
      assert.ok(
        message.includes('trusttunnel-1.3.1-1.armv7hl.rpm'),
        `message must name the file: ${message}`,
      );
      return true;
    },
  );
  assert.equal(existsSync(siteDir), false);
});

test('assemble_site_rejects_unindexed_arch', () => {
  const directory = nextWorkspaceDir('unindexed-arch');
  const rpmPath = join(directory, 'trusttunnel-1.3.1-1.aarch64.rpm');
  writeFileSync(rpmPath, 'fake rpm');
  const siteDir = join(directory, 'site');
  assert.throws(
    () =>
      assembleSite(
        siteOptions({
          rpms: [rpmPath],
          expectedDigests: { [basename(rpmPath)]: sha256File(rpmPath) },
          siteDir,
          archs: ['x86_64'],
        }),
      ),
    (error) => {
      const message = String(error.message);
      assert.ok(
        message.includes('trusttunnel-1.3.1-1.aarch64.rpm'),
        `message must name the file: ${message}`,
      );
      assert.ok(
        message.includes('aarch64'),
        `message must name the arch: ${message}`,
      );
      return true;
    },
  );
  assert.equal(existsSync(siteDir), false);
});

test('assemble_site_rejects_missing_rpm', () => {
  const directory = nextWorkspaceDir('missing-rpm');
  const missingPath = join(directory, 'trusttunnel-1.3.1-1.x86_64.rpm');
  const siteDir = join(directory, 'site');
  assert.throws(
    () =>
      assembleSite(
        siteOptions({
          rpms: [missingPath],
          expectedDigests: {},
          siteDir,
        }),
      ),
    (error) => {
      const message = String(error.message);
      assert.ok(
        message.includes(missingPath),
        `message must name the missing path: ${message}`,
      );
      return true;
    },
  );
  assert.equal(existsSync(siteDir), false);
});

test('assemble_site_rejects_missing_expected_digest', () => {
  const directory = nextWorkspaceDir('missing-digest');
  const rpmPath = join(directory, 'trusttunnel-1.3.1-1.x86_64.rpm');
  writeFileSync(rpmPath, 'fake rpm');
  const siteDir = join(directory, 'site');
  const options = siteOptions({ rpms: [rpmPath], siteDir });

  assert.throws(
    () => assembleSite({ ...options, expectedDigests: {} }),
    (error) => {
      const message = String(error.message);
      assert.ok(
        message.includes('trusttunnel-1.3.1-1.x86_64.rpm'),
        `message must name the asset: ${message}`,
      );
      assert.match(message, /digest/i);
      return true;
    },
  );

  assert.throws(
    () =>
      assembleSite({
        ...options,
        expectedDigests: {
          [basename(rpmPath)]: 'sha256:not-a-digest',
        },
      }),
    (error) => {
      const message = String(error.message);
      assert.ok(
        message.includes('trusttunnel-1.3.1-1.x86_64.rpm'),
        `message must name the asset: ${message}`,
      );
      assert.match(message, /digest/i);
      return true;
    },
  );
  assert.equal(existsSync(siteDir), false);
});

test('assemble_site_rejects_digest_mismatch', () => {
  const directory = nextWorkspaceDir('digest-mismatch');
  const rpmPath = join(directory, 'trusttunnel-1.3.1-1.x86_64.rpm');
  writeFileSync(rpmPath, 'fake rpm');
  const siteDir = join(directory, 'site');
  const assetName = basename(rpmPath);
  const expected = '0'.repeat(64);
  const actual = sha256File(rpmPath);
  assert.notEqual(actual, expected);
  assert.throws(
    () =>
      assembleSite(
        siteOptions({
          rpms: [rpmPath],
          expectedDigests: { [assetName]: expected },
          siteDir,
        }),
      ),
    (error) => {
      const message = String(error.message);
      for (const needle of [assetName, expected, actual]) {
        assert.ok(message.includes(needle), `message missing ${needle}: ${message}`);
      }
      return true;
    },
  );
  assert.equal(existsSync(siteDir), false);
});

test('assemble_site_rejects_zero_retained_assets', () => {
  const directory = nextWorkspaceDir('zero-retained');
  const rpmPath = join(directory, 'trusttunnel-1.3.1-1.x86_64.rpm');
  writeFileSync(rpmPath, 'fake rpm');
  const siteDir = join(directory, 'site');
  assert.throws(
    () =>
      assembleSite(
        siteOptions({
          rpms: [rpmPath],
          expectedDigests: { [basename(rpmPath)]: sha256File(rpmPath) },
          siteDir,
        }),
      ),
    (error) => {
      const message = String(error.message);
      assert.ok(
        message.includes('trusttunnel-client'),
        `message must name the package: ${message}`,
      );
      assert.match(message, /retained/i);
      return true;
    },
  );
  assert.equal(existsSync(siteDir), false);
});

test('assemble_site_fails_on_createrepo_error', () => {
  const directory = nextWorkspaceDir('createrepo-error');
  const rpmsDir = join(directory, 'rpms');
  mkdirSync(rpmsDir, { recursive: true });
  const entries = [];
  for (const [name, version] of [
    ['trusttunnel', '1.3.1'],
    ['trusttunnel-client', '1.3.0'],
  ]) {
    const rpmPath = join(rpmsDir, `${name}-${version}-1.x86_64.rpm`);
    writeFileSync(rpmPath, `fake ${name} rpm`);
    entries.push({
      rpmPath,
      assetName: basename(rpmPath),
      digest: sha256File(rpmPath),
    });
  }

  const binDir = join(directory, 'bin');
  mkdirSync(binDir, { recursive: true });
  const fakeCreaterepo = join(binDir, 'createrepo_c');
  writeFileSync(fakeCreaterepo, '#!/bin/sh\nexit 1\n');
  chmodSync(fakeCreaterepo, 0o755);

  const siteParent = join(directory, 'out');
  mkdirSync(siteParent, { recursive: true });
  const siteDir = join(siteParent, 'site');
  const previousPath = process.env.PATH;
  process.env.PATH = `${binDir}:${previousPath ?? ''}`;
  try {
    assert.throws(
      () =>
        assembleSite(
          siteOptions({
            rpms: entries.map((entry) => entry.rpmPath),
            expectedDigests: expectedDigestsFor(entries),
            siteDir,
          }),
        ),
      (error) => {
        const message = String(error.message);
        assert.ok(
          message.includes('createrepo_c'),
          `message must name createrepo_c: ${message}`,
        );
        return true;
      },
    );
  } finally {
    if (previousPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = previousPath;
    }
  }
  assert.equal(existsSync(siteDir), false);
  assert.deepEqual(readdirSync(siteParent), []);
});

test('assemble_site_flat_layout', { skip: !hasSignedSiteTools }, () => {
  const signed = setupSigningFixture();
  const entries = [
    buildFixtureRpm({ name: 'trusttunnel', version: '1.3.1' }),
    buildFixtureRpm({ name: 'trusttunnel-client', version: '1.3.0' }),
  ];
  const parent = nextWorkspaceDir('flat-layout');
  const siteDir = join(parent, 'site');
  const versions = {
    trusttunnel: ['1.3.1-1'],
    'trusttunnel-client': ['1.3.0-1'],
  };
  const result = assembleSite(
    siteOptions({
      rpms: entries.map((entry) => entry.rpmPath),
      expectedDigests: expectedDigestsFor(entries),
      siteDir,
      signer: { keyId: signed.fingerprint, gnupgHome: signed.gnupgHome },
      versions,
    }),
  );

  for (const entry of entries) {
    assert.ok(
      existsSync(join(siteDir, entry.assetName)),
      `missing site rpm ${entry.assetName}`,
    );
  }
  for (const relative of [
    'repodata/repomd.xml',
    'repodata/repomd.xml.asc',
    'trusttunnel.repo',
    'index.html',
    'keys/trusttunnel.asc',
  ]) {
    assert.ok(existsSync(join(siteDir, relative)), `missing ${relative}`);
  }
  assert.equal(existsSync(join(siteDir, 'repodata', 'repomd.xml.sig')), false);
  assert.equal(existsSync(join(siteDir, 'pool')), false);
  assert.ok(
    listRelativeFiles(siteDir).every((file) => !file.endsWith('.zck')),
    'unexpected .zck file in site',
  );

  const repomdXml = readFileSync(
    join(siteDir, 'repodata', 'repomd.xml'),
    'utf8',
  );
  for (const type of ['primary', 'filelists', 'other']) {
    const href = repomdDataHref(repomdXml, type);
    assert.ok(href, `repomd.xml missing ${type} data`);
    assert.match(
      href,
      new RegExp(`^repodata/[0-9a-f]{64}-${type}\\.xml\\.gz$`),
    );
  }

  const primaryPackages = parsePrimaryPackages(readPrimaryXml(siteDir));
  assert.equal(primaryPackages.length, entries.length);
  for (const entry of entries) {
    const siteRpmPath = join(siteDir, entry.assetName);
    const record = primaryPackages.find(
      (candidate) => candidate.href === entry.assetName,
    );
    assert.ok(record, `primary metadata missing ${entry.assetName}`);
    assert.equal(record.name, entry.pkg.name);
    assert.equal(record.ver, entry.version);
    assert.equal(record.rel, String(entry.revision));
    assert.equal(record.arch, entry.arch);
    assert.equal(record.checksum, sha256File(siteRpmPath));
    assert.equal(record.size, statSync(siteRpmPath).size);
  }
  assert.equal(result.fingerprint, signed.fingerprint.toUpperCase());
  assert.deepEqual(result.versions, versions);
});

test(
  'assemble_site_repo_file_and_landing_page',
  { skip: !hasSignedSiteTools },
  () => {
    const signed = setupSigningFixture();
    const entries = [
      buildFixtureRpm({ name: 'trusttunnel', version: '1.3.1' }),
      buildFixtureRpm({ name: 'trusttunnel-client', version: '1.3.0' }),
    ];
    const siteDir = join(nextWorkspaceDir('repo-landing'), 'site');
    const pagesUrl = 'https://example.test/repo/';
    const keyPath = 'keys/trusttunnel.asc';
    const versions = {
      trusttunnel: ['1.3.1-1'],
      'trusttunnel-client': ['1.3.0-1'],
    };
    assembleSite(
      siteOptions({
        rpms: entries.map((entry) => entry.rpmPath),
        expectedDigests: expectedDigestsFor(entries),
        siteDir,
        keyPath,
        pagesUrl,
        signer: { keyId: signed.fingerprint, gnupgHome: signed.gnupgHome },
        versions,
      }),
    );

    const repoFile = readFileSync(join(siteDir, 'trusttunnel.repo'), 'utf8');
    assert.equal(
      repoFile,
      [
        '[trusttunnel]',
        'name=TrustTunnel',
        `baseurl=${pagesUrl}`,
        'enabled=1',
        'gpgcheck=1',
        'repo_gpgcheck=1',
        'gpgkey=file:///etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel',
      ].join('\n') + '\n',
    );

    const html = readFileSync(join(siteDir, 'index.html'), 'utf8');
    for (const needle of [
      'https://example.test/repo/keys/trusttunnel.asc',
      'https://example.test/repo/trusttunnel.repo',
      signed.fingerprint,
      '<tr><td>trusttunnel</td><td>1.3.1-1</td></tr>',
      '<tr><td>trusttunnel-client</td><td>1.3.0-1</td></tr>',
      'sudo curl -fsSL https://example.test/repo/keys/trusttunnel.asc -o /etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel',
      'sudo curl -fsSL https://example.test/repo/trusttunnel.repo -o /etc/yum.repos.d/trusttunnel.repo',
      'sudo rpm --import /etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel',
      'sudo dnf makecache',
      'sudo dnf install trusttunnel-client trusttunnel',
    ]) {
      assert.ok(html.includes(needle), `index.html missing ${needle}`);
    }
    for (const placeholder of placeholders) {
      assert.ok(!html.includes(placeholder), `placeholder ${placeholder} remains`);
    }
  },
);

test(
  'assemble_site_exports_armored_key',
  { skip: !hasSignedSiteTools },
  () => {
    const signed = setupSigningFixture();
    const entries = [
      buildFixtureRpm({ name: 'trusttunnel', version: '1.3.1' }),
      buildFixtureRpm({ name: 'trusttunnel-client', version: '1.3.0' }),
    ];
    const siteDir = join(nextWorkspaceDir('armored-key'), 'site');
    assembleSite(
      siteOptions({
        rpms: entries.map((entry) => entry.rpmPath),
        expectedDigests: expectedDigestsFor(entries),
        siteDir,
        signer: { keyId: signed.fingerprint, gnupgHome: signed.gnupgHome },
      }),
    );

    const keyFile = join(siteDir, 'keys', 'trusttunnel.asc');
    const armored = readFileSync(keyFile, 'utf8');
    assert.ok(
      armored.startsWith('-----BEGIN PGP PUBLIC KEY BLOCK-----'),
      'exported key is not armored',
    );
    withTemporaryGnupg((env) => {
      const imported = spawnSync('gpg', ['--batch', '--import', keyFile], {
        encoding: 'utf8',
        env,
      });
      assert.equal(
        imported.status,
        0,
        `gpg import failed: ${imported.stderr ?? ''}`,
      );
      const listed = spawnSync(
        'gpg',
        ['--batch', '--with-colons', '--list-keys'],
        { encoding: 'utf8', env },
      );
      assert.equal(
        listed.status,
        0,
        `gpg key listing failed: ${listed.stderr ?? ''}`,
      );
      const fingerprints = (listed.stdout ?? '')
        .split(/\r?\n/)
        .filter((line) => line.startsWith('fpr:'))
        .map((line) => line.split(':')[9].toUpperCase());
      assert.ok(
        fingerprints.includes(signed.fingerprint),
        'exported key does not contain the signing fingerprint',
      );
    });
  },
);

test(
  'assemble_site_signs_packages_and_metadata',
  { skip: !hasSignedSiteTools },
  () => {
    const signed = setupSigningFixture();
    const entries = [
      buildFixtureRpm({ name: 'trusttunnel', version: '1.3.1' }),
      buildFixtureRpm({ name: 'trusttunnel-client', version: '1.3.0' }),
    ];
    const siteDir = join(nextWorkspaceDir('signed-site'), 'site');
    assembleSite(
      siteOptions({
        rpms: entries.map((entry) => entry.rpmPath),
        expectedDigests: expectedDigestsFor(entries),
        siteDir,
        signer: { keyId: signed.fingerprint, gnupgHome: signed.gnupgHome },
      }),
    );

    const keyFile = join(siteDir, 'keys', 'trusttunnel.asc');
    for (const entry of entries) {
      assert.doesNotThrow(
        () => verifyRpmSignature(join(siteDir, entry.assetName), keyFile),
        `rpm signature check failed for ${entry.assetName}`,
      );
    }
    withTemporaryGnupg((env) => {
      const imported = spawnSync('gpg', ['--batch', '--import', keyFile], {
        encoding: 'utf8',
        env,
      });
      assert.equal(
        imported.status,
        0,
        `gpg import failed: ${imported.stderr ?? ''}`,
      );
      const verified = spawnSync(
        'gpg',
        [
          '--batch',
          '--verify',
          'repodata/repomd.xml.asc',
          'repodata/repomd.xml',
        ],
        { cwd: siteDir, encoding: 'utf8', env },
      );
      assert.equal(
        verified.status,
        0,
        `repomd.xml signature verification failed: ${verified.stderr ?? ''}`,
      );
    });
  },
);

test('assemble_site_multiple_revisions', { skip: !hasAssemblyTools }, () => {
  const entries = [
    buildFixtureRpm({ name: 'trusttunnel', version: '1.3.1', revision: 1 }),
    buildFixtureRpm({ name: 'trusttunnel', version: '1.3.1', revision: 2 }),
    buildFixtureRpm({ name: 'trusttunnel-client', version: '1.3.0', revision: 1 }),
  ];
  const siteDir = join(nextWorkspaceDir('multiple-revisions'), 'site');
  const versions = {
    trusttunnel: ['1.3.1-2', '1.3.1-1'],
    'trusttunnel-client': ['1.3.0-1'],
  };
  const result = assembleSite(
    siteOptions({
      rpms: entries.map((entry) => entry.rpmPath),
      expectedDigests: expectedDigestsFor(entries),
      siteDir,
      versions,
    }),
  );
  assert.deepEqual(result.versions, versions);
  const hrefs = parsePrimaryPackages(readPrimaryXml(siteDir)).map(
    (entry) => entry.href,
  );
  for (const expected of [
    'trusttunnel-1.3.1-1.x86_64.rpm',
    'trusttunnel-1.3.1-2.x86_64.rpm',
    'trusttunnel-client-1.3.0-1.x86_64.rpm',
  ]) {
    assert.ok(hrefs.includes(expected), `primary metadata missing ${expected}`);
  }
  const html = readFileSync(join(siteDir, 'index.html'), 'utf8');
  assert.ok(
    html.includes('<tr><td>trusttunnel</td><td>1.3.1-2, 1.3.1-1</td></tr>'),
    'landing page missing multiple revisions',
  );
});

test('assemble_site_derives_versions_when_omitted', { skip: !hasAssemblyTools }, () => {
  const entries = [
    buildFixtureRpm({ name: 'trusttunnel', version: '1.3.1', revision: 1 }),
    buildFixtureRpm({ name: 'trusttunnel', version: '1.3.0', revision: 1 }),
    buildFixtureRpm({ name: 'trusttunnel', version: '1.3.1', revision: 2 }),
    buildFixtureRpm({ name: 'trusttunnel-client', version: '1.3.0', revision: 1 }),
  ];
  const siteDir = join(nextWorkspaceDir('derived-versions'), 'site');
  const result = assembleSite(
    siteOptions({
      rpms: entries.map((entry) => entry.rpmPath),
      expectedDigests: expectedDigestsFor(entries),
      siteDir,
    }),
  );
  assert.deepEqual(result.versions, {
    trusttunnel: ['1.3.1-2', '1.3.1-1', '1.3.0-1'],
    'trusttunnel-client': ['1.3.0-1'],
  });
  const html = readFileSync(join(siteDir, 'index.html'), 'utf8');
  assert.ok(
    html.includes(
      '<tr><td>trusttunnel</td><td>1.3.1-2, 1.3.1-1, 1.3.0-1</td></tr>',
    ),
    'landing page missing derived versions',
  );
});

test(
  'assemble_site_unsigned_omits_signature_artifacts',
  { skip: !hasAssemblyTools },
  () => {
    const entries = [
      buildFixtureRpm({ name: 'trusttunnel', version: '1.3.1' }),
      buildFixtureRpm({ name: 'trusttunnel-client', version: '1.3.0' }),
    ];
    const siteDir = join(nextWorkspaceDir('unsigned-site'), 'site');
    const result = assembleSite(
      siteOptions({
        rpms: entries.map((entry) => entry.rpmPath),
        expectedDigests: expectedDigestsFor(entries),
        siteDir,
      }),
    );
    assert.ok(existsSync(join(siteDir, 'repodata', 'repomd.xml')));
    assert.ok(existsSync(join(siteDir, 'trusttunnel.repo')));
    assert.equal(existsSync(join(siteDir, 'keys', 'trusttunnel.asc')), false);
    assert.equal(
      existsSync(join(siteDir, 'repodata', 'repomd.xml.asc')),
      false,
    );
    assert.equal(result.fingerprint, null);
    const html = readFileSync(join(siteDir, 'index.html'), 'utf8');
    assert.ok(html.includes('Key fingerprint: <code></code>'));
    assert.ok(!html.includes('null'));
  },
);

test(
  'assemble_site_replaces_site_dir_only_on_success',
  { skip: !hasSignedSiteTools },
  () => {
    const signed = setupSigningFixture();
    const entries = [
      buildFixtureRpm({ name: 'trusttunnel', version: '1.3.1' }),
      buildFixtureRpm({ name: 'trusttunnel-client', version: '1.3.0' }),
    ];
    const parent = nextWorkspaceDir('replace-site');
    const siteDir = join(parent, 'site');
    mkdirSync(siteDir, { recursive: true });
    const marker = join(siteDir, 'marker.txt');
    writeFileSync(marker, 'old site\n');
    const options = siteOptions({
      rpms: entries.map((entry) => entry.rpmPath),
      expectedDigests: expectedDigestsFor(entries),
      siteDir,
    });

    assert.throws(
      () =>
        assembleSite({
          ...options,
          signer: {
            keyId: '0000000000000000000000000000000000000000',
            gnupgHome: signed.gnupgHome,
          },
        }),
      /gpg|rpmsign|export|fingerprint|sign/i,
    );
    assert.equal(readFileSync(marker, 'utf8'), 'old site\n');
    assert.deepEqual(readdirSync(siteDir), ['marker.txt']);
    assert.deepEqual(readdirSync(parent), ['site']);

    assembleSite({ ...options, signer: null });
    assert.equal(existsSync(marker), false);
    assert.ok(existsSync(join(siteDir, 'index.html')));
    assert.deepEqual(readdirSync(parent), ['site']);
  },
);

test('verify_site_accepts_signed_site', { skip: !hasSignedSiteTools }, () => {
  const signed = setupSigningFixture();
  const entries = [
    buildFixtureRpm({ name: 'trusttunnel', version: '1.3.1' }),
    buildFixtureRpm({ name: 'trusttunnel-client', version: '1.3.0' }),
  ];
  const siteDir = join(nextWorkspaceDir('verify-signed-site'), 'site');
  assembleSite(
    siteOptions({
      rpms: entries.map((entry) => entry.rpmPath),
      expectedDigests: expectedDigestsFor(entries),
      siteDir,
      signer: { keyId: signed.fingerprint, gnupgHome: signed.gnupgHome },
    }),
  );
  assert.doesNotThrow(() => verifySite(siteDir, join(siteDir, keyPath)));
});

test(
  'verify_site_accepts_unsigned_site_without_key',
  { skip: !hasAssemblyTools },
  () => {
    const entries = [
      buildFixtureRpm({ name: 'trusttunnel', version: '1.3.1' }),
      buildFixtureRpm({ name: 'trusttunnel-client', version: '1.3.0' }),
    ];
    const siteDir = join(nextWorkspaceDir('verify-unsigned-site'), 'site');
    assembleSite(
      siteOptions({
        rpms: entries.map((entry) => entry.rpmPath),
        expectedDigests: expectedDigestsFor(entries),
        siteDir,
      }),
    );
    assert.doesNotThrow(() => verifySite(siteDir, null));
  },
);

test('verify_site_accepts_minimal_unsigned_site', { skip: !hasGzip }, () => {
  const siteDir = join(nextWorkspaceDir('verify-minimal-site'), 'site');
  createMinimalUnsignedSite(siteDir);
  assert.doesNotThrow(() => verifySite(siteDir, null));
});

test(
  'verify_site_rejects_missing_metadata_file',
  { skip: !hasAssemblyTools },
  () => {
    const entries = [
      buildFixtureRpm({ name: 'trusttunnel', version: '1.3.1' }),
      buildFixtureRpm({ name: 'trusttunnel-client', version: '1.3.0' }),
    ];
    const siteDir = join(nextWorkspaceDir('verify-missing-metadata'), 'site');
    assembleSite(
      siteOptions({
        rpms: entries.map((entry) => entry.rpmPath),
        expectedDigests: expectedDigestsFor(entries),
        siteDir,
      }),
    );
    const repomdXml = readFileSync(
      join(siteDir, 'repodata', 'repomd.xml'),
      'utf8',
    );
    const metadataHref = repomdDataHref(repomdXml, 'filelists');
    assert.ok(metadataHref, 'repomd.xml missing filelists metadata');
    rmSync(join(siteDir, metadataHref));
    assert.throws(
      () => verifySite(siteDir, null),
      (error) => {
        const message = String(error.message);
        assert.ok(
          message.includes(metadataHref),
          `message must name the file: ${message}`,
        );
        return true;
      },
    );
  },
);

test('verify_site_rejects_metadata_checksum', { skip: !hasAssemblyTools }, () => {
  const entries = [
    buildFixtureRpm({ name: 'trusttunnel', version: '1.3.1' }),
    buildFixtureRpm({ name: 'trusttunnel-client', version: '1.3.0' }),
  ];
  const siteDir = join(nextWorkspaceDir('verify-metadata-checksum'), 'site');
  assembleSite(
    siteOptions({
      rpms: entries.map((entry) => entry.rpmPath),
      expectedDigests: expectedDigestsFor(entries),
      siteDir,
    }),
  );
  const repomdXml = readFileSync(join(siteDir, 'repodata', 'repomd.xml'), 'utf8');
  const metadataHref = repomdDataHref(repomdXml, 'filelists');
  assert.ok(metadataHref, 'repomd.xml missing filelists metadata');
  const metadataPath = join(siteDir, metadataHref);
  writeFileSync(
    metadataPath,
    Buffer.concat([readFileSync(metadataPath), Buffer.from('tampered')]),
  );
  assert.throws(
    () => verifySite(siteDir, null),
    (error) => {
      const message = String(error.message);
      assert.ok(
        message.includes(metadataHref),
        `message must name the file: ${message}`,
      );
      assert.match(message, /size|checksum/i);
      return true;
    },
  );
});

test(
  'verify_site_rejects_bad_repomd_signature',
  { skip: !hasSignedSiteTools },
  () => {
    const signed = setupSigningFixture();
    const entries = [
      buildFixtureRpm({ name: 'trusttunnel', version: '1.3.1' }),
      buildFixtureRpm({ name: 'trusttunnel-client', version: '1.3.0' }),
    ];
    const siteDir = join(nextWorkspaceDir('verify-bad-signature'), 'site');
    assembleSite(
      siteOptions({
        rpms: entries.map((entry) => entry.rpmPath),
        expectedDigests: expectedDigestsFor(entries),
        siteDir,
        signer: { keyId: signed.fingerprint, gnupgHome: signed.gnupgHome },
      }),
    );
    writeFileSync(
      join(siteDir, 'repodata', 'repomd.xml.asc'),
      'this is not a valid signature\n',
    );
    assert.throws(
      () => verifySite(siteDir, join(siteDir, keyPath)),
      (error) => {
        const message = String(error.message);
        assert.ok(
          message.includes('repomd.xml'),
          `message must name repomd.xml: ${message}`,
        );
        assert.match(message, /signature/i);
        return true;
      },
    );
  },
);

test('verify_site_rejects_unsigned_package', { skip: !hasSignedSiteTools }, () => {
  const signed = setupSigningFixture();
  const entries = [
    buildFixtureRpm({ name: 'trusttunnel', version: '1.3.1' }),
    buildFixtureRpm({ name: 'trusttunnel-client', version: '1.3.0' }),
  ];
  const siteDir = join(nextWorkspaceDir('verify-unsigned-package'), 'site');
  assembleSite(
    siteOptions({
      rpms: entries.map((entry) => entry.rpmPath),
      expectedDigests: expectedDigestsFor(entries),
      siteDir,
      signer: {
        keyId: signed.fingerprint,
        gnupgHome: signed.gnupgHome,
        signRpms: false,
      },
    }),
  );
  assert.throws(
    () => verifySite(siteDir, join(siteDir, keyPath)),
    (error) => {
      const message = String(error.message);
      assert.ok(
        entries.some((entry) => message.includes(entry.assetName)),
        `message must name an rpm file: ${message}`,
      );
      assert.match(message, /signature/i);
      return true;
    },
  );
});

test(
  'verify_site_rejects_missing_package_file',
  { skip: !hasAssemblyTools },
  () => {
    const entries = [
      buildFixtureRpm({ name: 'trusttunnel', version: '1.3.1' }),
      buildFixtureRpm({ name: 'trusttunnel-client', version: '1.3.0' }),
    ];
    const siteDir = join(nextWorkspaceDir('verify-missing-package'), 'site');
    assembleSite(
      siteOptions({
        rpms: entries.map((entry) => entry.rpmPath),
        expectedDigests: expectedDigestsFor(entries),
        siteDir,
      }),
    );
    const removed = entries[0];
    rmSync(join(siteDir, removed.assetName));
    assert.throws(
      () => verifySite(siteDir, null),
      (error) => {
        const message = String(error.message);
        assert.ok(
          message.includes(removed.assetName),
          `message must name the rpm file: ${message}`,
        );
        return true;
      },
    );
  },
);

test(
  'verify_site_rejects_unindexed_package_file',
  { skip: !hasAssemblyTools },
  () => {
    const entries = [
      buildFixtureRpm({ name: 'trusttunnel', version: '1.3.1' }),
      buildFixtureRpm({ name: 'trusttunnel-client', version: '1.3.0' }),
    ];
    const siteDir = join(nextWorkspaceDir('verify-unindexed-package'), 'site');
    assembleSite(
      siteOptions({
        rpms: entries.map((entry) => entry.rpmPath),
        expectedDigests: expectedDigestsFor(entries),
        siteDir,
      }),
    );
    const copiedName = 'trusttunnel-1.3.2-1.x86_64.rpm';
    copyFileSync(
      join(siteDir, entries[0].assetName),
      join(siteDir, copiedName),
    );
    assert.throws(
      () => verifySite(siteDir, null),
      (error) => {
        const message = String(error.message);
        assert.ok(
          message.includes(copiedName),
          `message must name the new rpm file: ${message}`,
        );
        return true;
      },
    );
  },
);

test('verify_site_rejects_wrong_primary_metadata', { skip: !hasGzip }, () => {
  const cases = [
    ['name', 'wrong-package'],
    ['version', '9.9.9'],
    ['release', '9'],
    ['arch', 'aarch64'],
    ['checksum', 'f'.repeat(64)],
    ['size', 1],
  ];
  for (const [field, value] of cases) {
    const siteDir = join(nextWorkspaceDir(`wrong-primary-${field}`), 'site');
    const { rpmName } = createMinimalUnsignedSite(siteDir, {
      [field]: value,
    });
    assert.throws(
      () => verifySite(siteDir, null),
      (error) => {
        const message = String(error.message);
        assert.ok(
          message.includes(rpmName),
          `message must name the rpm file for ${field}: ${message}`,
        );
        assert.ok(
          message.includes(field),
          `message must name the changed field ${field}: ${message}`,
        );
        return true;
      },
    );
  }
});
