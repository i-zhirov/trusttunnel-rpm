import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, chmodSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  packages,
  parseUpstreamTag,
  rpmFileName,
  requiredAssetName,
  compareVersions,
  compareRevisions,
  parseOwnAssetName,
  selectAsset,
  selectRetainedAssets,
  validateDigest,
} from './packages.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const configUrl = pathToFileURL(join(root, 'scripts', 'config.js')).href;

function loadConfig(env) {
  const childEnv = { ...process.env, ...env };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete childEnv[key];
  }
  const script = `
    const config = await import(${JSON.stringify(configUrl)});
    console.log(JSON.stringify({
      repoSlug: config.repoSlug,
      defaultBranch: config.defaultBranch,
      repoUrl: config.repoUrl,
      pagesUrl: config.pagesUrl,
      keyPath: config.keyPath,
      keyUrl: config.keyUrl,
      keyInstallPath: config.keyInstallPath,
      repoFileName: config.repoFileName,
      repoFileUrl: config.repoFileUrl,
      templateValues: config.templateValues,
    }));
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', script], {
    encoding: 'utf8',
    env: childEnv,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim());
}

const unchangedConfig = {
  defaultBranch: 'master',
  keyPath: 'keys/trusttunnel.asc',
  keyInstallPath: '/etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel',
  repoFileName: 'trusttunnel.repo',
};

function assertConfigDerivation(config) {
  assert.match(config.repoSlug, /^[^/\s]+\/[^/\s]+$/);
  const [owner, name] = config.repoSlug.split('/');
  const repoUrl = `https://github.com/${config.repoSlug}`;
  const pagesUrl = `https://${owner}.github.io/${name}/`;
  const keyUrl = `${pagesUrl}keys/trusttunnel.asc`;
  const repoFileUrl = `${pagesUrl}trusttunnel.repo`;
  assert.equal(config.repoUrl, repoUrl);
  assert.equal(config.pagesUrl, pagesUrl);
  assert.equal(config.keyUrl, keyUrl);
  assert.equal(config.repoFileUrl, repoFileUrl);
  assert.deepEqual(config.templateValues, {
    pagesUrl,
    keyUrl,
    keyInstallPath: unchangedConfig.keyInstallPath,
    repoFileUrl,
  });
  for (const [key, value] of Object.entries(unchangedConfig)) {
    assert.equal(config[key], value, `unexpected ${key}`);
  }
}

test('package_manifest', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'trusttunnel-rpm');
  assert.equal(pkg.version, '0.0.0');
  assert.equal(pkg.private, true);
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.license, 'Apache-2.0');
  assert.equal(pkg.engines?.node, '>=18');
  assert.equal(pkg.scripts?.test, 'node --test');
  for (const field of [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
    'bundledDependencies',
    'bundleDependencies',
  ]) {
    assert.equal(field in pkg, false, `unexpected dependency field: ${field}`);
  }
});

test('license_file', () => {
  const text = readFileSync(join(root, 'LICENSE'), 'utf8');
  assert.ok(text.trim().length > 0);
  assert.match(text, /Apache License/);
  assert.match(text, /Version 2\.0/);
});

test('upstream_key_file', () => {
  const text = readFileSync(join(root, 'pgp', 'upstream-release.asc'), 'utf8');
  const lines = text.split(/\r?\n/);
  const begin = lines.findIndex((line) => line.trim() === '-----BEGIN PGP PUBLIC KEY BLOCK-----');
  const end = lines.findIndex((line) => line.trim() === '-----END PGP PUBLIC KEY BLOCK-----');
  assert.ok(begin >= 0, 'missing BEGIN PGP PUBLIC KEY BLOCK marker');
  assert.ok(end > begin, 'missing END PGP PUBLIC KEY BLOCK marker');
  const body = lines
    .slice(begin + 1, end)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^[A-Za-z][A-Za-z0-9-]*: /.test(line));
  assert.ok(
    body.some((line) => /^[A-Za-z0-9+/]{16,}={0,2}$/.test(line)),
    'key block must contain base64 key data',
  );
});

const hasGpg = spawnSync('gpg', ['--version'], { stdio: 'ignore' }).status === 0;

test('upstream_key_fingerprint', { skip: !hasGpg ? 'gpg not on PATH' : false }, () => {
  const home = mkdtempSync(join(tmpdir(), 'trusttunnel-gpg-'));
  try {
    chmodSync(home, 0o700);
    const key = readFileSync(join(root, 'pgp', 'upstream-release.asc'));
    const imported = spawnSync('gpg', ['--homedir', home, '--batch', '--import'], {
      input: key,
      encoding: 'utf8',
    });
    assert.equal(imported.status, 0, imported.stderr);
    const listed = spawnSync(
      'gpg',
      ['--homedir', home, '--batch', '--with-colons', '--list-keys'],
      { encoding: 'utf8' },
    );
    assert.equal(listed.status, 0, listed.stderr);
    const fingerprints = listed.stdout
      .split('\n')
      .filter((line) => line.startsWith('fpr:'))
      .map((line) => line.split(':')[9]);
    assert.ok(
      fingerprints.includes('28645AC9776EC4C00BCE2AFC0FE641E7235E2EC6'),
      `unexpected fingerprints: ${fingerprints.join(', ')}`,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('config_defaults', () => {
  const config = loadConfig({ GITHUB_REPOSITORY: undefined });
  assertConfigDerivation(config);
});

test('config_ignores_blank_github_repository', () => {
  const blank = loadConfig({ GITHUB_REPOSITORY: '   ' });
  const unset = loadConfig({ GITHUB_REPOSITORY: undefined });
  assertConfigDerivation(blank);
  assert.deepEqual(blank, unset);
});

test('config_reads_github_repository', () => {
  const config = loadConfig({ GITHUB_REPOSITORY: 'example/repo' });
  assert.equal(config.repoSlug, 'example/repo');
  assert.equal(config.repoUrl, 'https://github.com/example/repo');
  assert.equal(config.pagesUrl, 'https://example.github.io/repo/');
  assert.equal(config.keyUrl, 'https://example.github.io/repo/keys/trusttunnel.asc');
  assert.equal(config.repoFileUrl, 'https://example.github.io/repo/trusttunnel.repo');
  assert.deepEqual(config.templateValues, {
    pagesUrl: 'https://example.github.io/repo/',
    keyUrl: 'https://example.github.io/repo/keys/trusttunnel.asc',
    keyInstallPath: '/etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel',
    repoFileUrl: 'https://example.github.io/repo/trusttunnel.repo',
  });
  assert.equal(config.defaultBranch, 'master');
  assert.equal(config.keyPath, 'keys/trusttunnel.asc');
  assert.equal(config.keyInstallPath, '/etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel');
  assert.equal(config.repoFileName, 'trusttunnel.repo');
});

test('config_template_values', () => {
  const config = loadConfig({ GITHUB_REPOSITORY: 'other/example' });
  assert.deepEqual(config.templateValues, {
    pagesUrl: config.pagesUrl,
    keyUrl: config.keyUrl,
    keyInstallPath: config.keyInstallPath,
    repoFileUrl: config.repoFileUrl,
  });
  assert.equal(config.pagesUrl, 'https://other.github.io/example/');
});

test('manifest_contract', () => {
  assert.equal(packages.length, 2);
  assert.deepEqual(
    packages.map((pkg) => pkg.name),
    ['trusttunnel', 'trusttunnel-client'],
  );

  const manifestKeys = [
    'arches',
    'binary',
    'homepage',
    'license',
    'name',
    'recommends',
    'requires',
    'revision',
    'spec',
    'summary',
    'upstreamFingerprint',
    'upstreamRepo',
  ];
  for (const pkg of packages) {
    assert.deepEqual(Object.keys(pkg).sort(), manifestKeys);
    assert.deepEqual(Object.keys(pkg.arches).sort(), ['aarch64', 'x86_64']);
    assert.ok(pkg.arches.x86_64 instanceof RegExp);
    assert.ok(pkg.arches.aarch64 instanceof RegExp);
  }

  const endpoint = packages[0];
  assert.equal(endpoint.name, 'trusttunnel');
  assert.equal(endpoint.upstreamRepo, 'TrustTunnel/TrustTunnel');
  assert.equal(endpoint.binary, 'trusttunnel_endpoint');
  assert.equal(endpoint.revision, 1);
  assert.equal(endpoint.upstreamFingerprint, '28645AC9776EC4C00BCE2AFC0FE641E7235E2EC6');
  assert.equal(endpoint.homepage, 'https://github.com/TrustTunnel/TrustTunnel');
  assert.equal(endpoint.license, 'Apache-2.0');
  assert.equal(endpoint.summary, 'TrustTunnel endpoint');
  assert.deepEqual(endpoint.requires, ['Requires(pre): shadow-utils']);
  assert.deepEqual(endpoint.recommends, []);
  assert.equal(endpoint.spec, 'packaging/trusttunnel/package.spec.in');

  const client = packages[1];
  assert.equal(client.name, 'trusttunnel-client');
  assert.equal(client.upstreamRepo, 'TrustTunnel/TrustTunnelClient');
  assert.equal(client.binary, 'trusttunnel_client');
  assert.equal(client.revision, 1);
  assert.equal(client.upstreamFingerprint, '28645AC9776EC4C00BCE2AFC0FE641E7235E2EC6');
  assert.equal(client.homepage, 'https://github.com/TrustTunnel/TrustTunnelClient');
  assert.equal(client.license, 'Apache-2.0');
  assert.equal(client.summary, 'TrustTunnel VPN client');
  assert.deepEqual(client.requires, ['Requires: ca-certificates, iproute']);
  assert.deepEqual(client.recommends, ['Recommends: systemd-resolved']);
  assert.equal(client.spec, 'packaging/trusttunnel-client/package.spec.in');

  const assertMatches = (regex, name) => {
    assert.equal(regex.test(name), true, `expected match: ${name}`);
  };
  const assertRejects = (regex, name) => {
    assert.equal(regex.test(name), false, `expected reject: ${name}`);
  };

  assertMatches(endpoint.arches.x86_64, 'trusttunnel-v1.3.1-linux-x86_64.tar.gz');
  for (const name of [
    'trusttunnel-v1.3.1-linux-aarch64.tar.gz',
    'trusttunnel-v1.3.1-linux-x86_64-dbgsym.tar.gz',
    'trusttunnel-v1.3.1-linux-x86_64.tar.gz.sig',
    'trusttunnel-v1.3.1-linux-armv7.tar.gz',
    'trusttunnel-v1.3.1-linux-mips.tar.gz',
    'trusttunnel-v1.3.1-linux-mipsel.tar.gz',
  ]) {
    assertRejects(endpoint.arches.x86_64, name);
  }

  assertMatches(endpoint.arches.aarch64, 'trusttunnel-v1.3.1-linux-aarch64.tar.gz');
  assertRejects(endpoint.arches.aarch64, 'trusttunnel-v1.3.1-linux-x86_64.tar.gz');
  assertRejects(endpoint.arches.aarch64, 'trusttunnel-v1.3.1-linux-aarch64.tar.gz.sig');

  assertMatches(client.arches.x86_64, 'trusttunnel_client-v1.3.0-linux-x86_64.tar.gz');
  for (const name of [
    'trusttunnel_client-v1.3.0-linux-aarch64.tar.gz',
    'trusttunnel_client-v1.3.0-linux-x86_64-dbgsym.tar.gz',
    'trusttunnel_client-v1.3.0-linux-x86_64.tar.gz.sig',
    'trusttunnel_client-v1.3.0-linux-armv7.tar.gz',
    'trusttunnel_client-v1.3.0-linux-mips.tar.gz',
    'trusttunnel_client-v1.3.0-linux-mipsel.tar.gz',
  ]) {
    assertRejects(client.arches.x86_64, name);
  }

  assertMatches(client.arches.aarch64, 'trusttunnel_client-v1.3.0-linux-aarch64.tar.gz');
  assertRejects(client.arches.aarch64, 'trusttunnel_client-v1.3.0-linux-x86_64.tar.gz');
  assertRejects(client.arches.aarch64, 'trusttunnel_client-v1.3.0-linux-aarch64.tar.gz.sig');
});

test('parse_upstream_tag', () => {
  assert.equal(parseUpstreamTag('v1.2.3'), '1.2.3');
  for (const tag of ['1.2.3', 'v1.2', 'v1.2.3-rc1', 'v1.2.3.4', 'latest', '']) {
    assert.throws(() => parseUpstreamTag(tag), `expected throw for ${JSON.stringify(tag)}`);
  }
});

test('rpm_file_name', () => {
  const [endpoint, client] = packages;
  assert.equal(
    rpmFileName(endpoint, '1.3.1', 1, 'x86_64'),
    'trusttunnel-1.3.1-1.x86_64.rpm',
  );
  assert.equal(
    rpmFileName(client, '1.3.0', 1, 'aarch64'),
    'trusttunnel-client-1.3.0-1.aarch64.rpm',
  );
  assert.equal(
    rpmFileName(endpoint, '1.3.1', 2, 'x86_64'),
    'trusttunnel-1.3.1-2.x86_64.rpm',
  );
});

test('required_asset_name', () => {
  const [endpoint, client] = packages;
  assert.equal(
    requiredAssetName(endpoint, '1.3.1', 1, 'x86_64'),
    'trusttunnel-1.3.1-1.x86_64.rpm',
  );
  assert.equal(
    requiredAssetName(endpoint, '1.3.1', 1, 'aarch64'),
    'trusttunnel-1.3.1-1.aarch64.rpm',
  );
  assert.equal(
    requiredAssetName(client, '1.3.0', 1, 'x86_64'),
    'trusttunnel-client-1.3.0-1.x86_64.rpm',
  );
  assert.equal(
    requiredAssetName(client, '1.3.0', 1, 'aarch64'),
    'trusttunnel-client-1.3.0-1.aarch64.rpm',
  );
  for (const pkg of packages) {
    for (const arch of Object.keys(pkg.arches)) {
      assert.equal(
        requiredAssetName(pkg, '1.3.1', 2, arch),
        rpmFileName(pkg, '1.3.1', 2, arch),
      );
    }
  }
});

test('compare_versions', () => {
  assert.ok(compareVersions('1.10.0', '1.9.0') > 0);
  assert.ok(compareVersions('1.9.0', '1.10.0') < 0);
  assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
  assert.ok(compareVersions('1.2.10', '1.2.9') > 0);
});

test('compare_revisions', () => {
  assert.ok(compareRevisions(10, 2) > 0);
  assert.ok(compareRevisions(2, 10) < 0);
  assert.equal(compareRevisions(3, 3), 0);
});

test('parse_own_asset_name', () => {
  const [endpoint, client] = packages;
  assert.deepEqual(parseOwnAssetName('trusttunnel-1.3.1-1.x86_64.rpm', endpoint), {
    version: '1.3.1',
    revision: 1,
    arch: 'x86_64',
  });
  const clientAsset = parseOwnAssetName('trusttunnel-client-1.3.0-10.aarch64.rpm', client);
  assert.deepEqual(clientAsset, { version: '1.3.0', revision: 10, arch: 'aarch64' });
  assert.equal(clientAsset.revision, 10);

  for (const name of [
    'trusttunnel-1.3.1.x86_64.rpm',
    'trusttunnel-1.3-1.x86_64.rpm',
    'trusttunnel-1.3.1-1.armv7hl.rpm',
    'trusttunnel-1.3.1-1.x86_64.rpm.sig',
    'trusttunnel-1.3.1-1.x86_64.rpm.sha256',
    'trusttunnel-client-1.3.0-1.x86_64.rpm',
    'other-1.3.1-1.x86_64.rpm',
    null,
    undefined,
    42,
  ]) {
    assert.equal(parseOwnAssetName(name, endpoint), null, `expected null for ${String(name)}`);
  }
  assert.equal(parseOwnAssetName('trusttunnel-1.3.1-1.x86_64.rpm', client), null);
});

test('select_asset', () => {
  const [endpoint] = packages;
  const release = {
    assets: [
      { name: 'trusttunnel-v1.3.1-linux-x86_64.tar.gz', size: 1 },
      { name: 'trusttunnel-v1.3.1-linux-x86_64-dbgsym.tar.gz' },
      { name: 'trusttunnel-v1.3.1-linux-x86_64.tar.gz.sig' },
      { name: 'trusttunnel-v1.3.1-linux-aarch64.tar.gz', size: 2 },
    ],
  };
  assert.equal(selectAsset(release, endpoint, 'x86_64'), release.assets[0]);
  assert.equal(selectAsset(release, endpoint, 'aarch64'), release.assets[3]);
  assert.equal(
    selectAsset(
      { assets: [{ name: 'trusttunnel-v1.3.1-linux-aarch64.tar.gz' }] },
      endpoint,
      'x86_64',
    ),
    null,
  );
  assert.equal(selectAsset({ assets: [] }, endpoint, 'aarch64'), null);
  assert.throws(() =>
    selectAsset(
      {
        assets: [
          { name: 'trusttunnel-v1.3.1-linux-x86_64.tar.gz' },
          { name: 'trusttunnel-v1.3.2-linux-x86_64.tar.gz' },
        ],
      },
      endpoint,
      'x86_64',
    ),
  );
  assert.throws(() => selectAsset(release, endpoint, 'armv7hl'));
});

test('validate_digest', () => {
  const valid = `sha256:${'0123456789abcdef'.repeat(4)}`;
  assert.equal(validateDigest(valid), valid);

  for (const digest of [
    undefined,
    null,
    42,
    `md5:${'a'.repeat(32)}`,
    `sha256:${'A'.repeat(64)}`,
    `sha256:${'a'.repeat(63)}`,
    `sha256:${'a'.repeat(65)}`,
  ]) {
    assert.throws(() => validateDigest(digest), `expected throw for ${String(digest)}`);
  }
});

test('select_retained_assets', () => {
  const [endpoint] = packages;
  const asset = (name, id) => ({ name, id });
  const assets140 = {
    a1: asset('trusttunnel-1.4.0-1.x86_64.rpm', '140-1-x86'),
    a2: asset('trusttunnel-1.4.0-2.aarch64.rpm', '140-2-arm'),
    a10x: asset('trusttunnel-1.4.0-10.x86_64.rpm', '140-10-x86'),
    a10a: asset('trusttunnel-1.4.0-10.aarch64.rpm', '140-10-arm'),
  };
  const assets200 = {
    a3: asset('trusttunnel-2.0.0-3.aarch64.rpm', '200-3-arm'),
  };
  const assets1100 = {
    a1: asset('trusttunnel-1.10.0-1.x86_64.rpm', '1100-1-x86'),
  };
  const releases = [
    {
      tag_name: 'trusttunnel-v1.2.0',
      assets: [asset('trusttunnel-1.2.0-1.x86_64.rpm', '120-1-x86')],
    },
    { tag_name: 'trusttunnel-v1.3.0', assets: [] },
    {
      tag_name: 'trusttunnel-v1.4.0',
      assets: [assets140.a1, assets140.a2, assets140.a10x, assets140.a10a],
    },
    {
      tag_name: 'trusttunnel-v1.5.0',
      assets: [
        asset('trusttunnel-1.5.0-1.armv7hl.rpm', '150-armv7'),
        asset('trusttunnel-1.5.0-1.x86_64.rpm.sig', '150-sig'),
        asset('trusttunnel-client-1.5.0-1.x86_64.rpm', '150-client'),
      ],
    },
    { tag_name: 'trusttunnel-v1.10.0', assets: [assets1100.a1] },
    { tag_name: 'trusttunnel-v2.0.0', assets: [assets200.a3] },
    {
      tag_name: 'trusttunnel-client-v9.9.9',
      assets: [asset('trusttunnel-client-9.9.9-1.x86_64.rpm', 'client-9.9.9')],
    },
  ];
  const snapshot = structuredClone(releases);

  const result = selectRetainedAssets(releases, endpoint);

  assert.deepEqual(
    result.map((entry) => entry.version),
    ['2.0.0', '1.10.0', '1.4.0'],
  );
  for (const entry of result) {
    assert.deepEqual(Object.keys(entry).sort(), ['assets', 'version']);
    for (const item of entry.assets) {
      assert.deepEqual(Object.keys(item).sort(), ['arch', 'asset', 'name', 'revision']);
    }
  }

  const v200 = result[0];
  assert.deepEqual(v200.assets, [
    {
      name: 'trusttunnel-2.0.0-3.aarch64.rpm',
      revision: 3,
      arch: 'aarch64',
      asset: assets200.a3,
    },
  ]);
  assert.equal(v200.assets[0].asset, assets200.a3);

  const v1100 = result[1];
  assert.deepEqual(v1100.assets, [
    {
      name: 'trusttunnel-1.10.0-1.x86_64.rpm',
      revision: 1,
      arch: 'x86_64',
      asset: assets1100.a1,
    },
  ]);
  assert.equal(v1100.assets[0].asset, assets1100.a1);

  const v140 = result[2];
  assert.deepEqual(
    v140.assets.map((item) => [item.name, item.revision, item.arch]),
    [
      ['trusttunnel-1.4.0-10.aarch64.rpm', 10, 'aarch64'],
      ['trusttunnel-1.4.0-10.x86_64.rpm', 10, 'x86_64'],
      ['trusttunnel-1.4.0-2.aarch64.rpm', 2, 'aarch64'],
      ['trusttunnel-1.4.0-1.x86_64.rpm', 1, 'x86_64'],
    ],
  );
  assert.equal(v140.assets[0].asset, assets140.a10a);
  assert.equal(v140.assets[1].asset, assets140.a10x);
  assert.equal(v140.assets[2].asset, assets140.a2);
  assert.equal(v140.assets[3].asset, assets140.a1);

  assert.deepEqual(releases, snapshot);
});
