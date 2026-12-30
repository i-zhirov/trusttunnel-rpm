import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packages } from './packages.js';
import {
  buildLocal,
  downloadUpstream,
  extractTarball,
  fetchLatestRelease,
  main,
  parseArgs,
  readAssetsState,
  readVersionsState,
  resolveExtracted,
  verifySha256,
  verifyUpstreamSignature,
  writeAssetsState,
  writeResultFile,
  writeVersionsState,
} from './build-repo.js';
import { verifySite } from './site.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

function toolAvailable(tool) {
  return spawnSync('sh', ['-c', `command -v ${tool} >/dev/null 2>&1`]).status === 0;
}

const hasTar = toolAvailable('tar');
const hasGpg = toolAvailable('gpg');

const hasBuildTools = ['rpmbuild', 'rpm', 'tar'].every(toolAvailable);
const hasUnsignedSiteTools = ['rpmbuild', 'rpm', 'createrepo_c', 'gzip', 'tar'].every(
  toolAvailable,
);
const hasSignedSiteTools = [
  'rpmbuild',
  'rpmsign',
  'rpm',
  'createrepo_c',
  'gpg',
  'gzip',
  'tar',
].every(toolAvailable);
const hasPackageSignTools = ['rpmbuild', 'rpmsign', 'rpm', 'gpg', 'tar'].every(
  toolAvailable,
);

function makeTempDir(prefix = 'trusttunnel-rpm-build-repo-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFetch(handler) {
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    const request = {
      url: String(url),
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      body: init.body,
    };
    requests.push(request);
    return handler(request);
  };
  return { fetchImpl, requests };
}

function jsonResponse(value, status = 200) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => JSON.parse(text),
    arrayBuffer: async () => {
      const buffer = Buffer.from(text);
      return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    },
  };
}

function bytesResponse(bytes, status = 200) {
  const buffer = Buffer.from(bytes);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => buffer.toString('utf8'),
    arrayBuffer: async () => {
      const copy = Buffer.from(buffer);
      return copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength);
    },
  };
}

function layoutWithTopDirectory(base, topName, files) {
  const top = join(base, topName);
  mkdirSync(top, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(top, name), content);
  }
  return top;
}

test('cli_flags', () => {
  const cwd = join(root, 'scripts');
  assert.deepEqual(parseArgs([], cwd), {
    root: cwd,
    siteDir: null,
    sign: false,
    packageName: null,
    publish: false,
    force: false,
    resultFile: null,
  });

  const parsed = parseArgs(
    ['--root', 'repository', '--site', 'site-output', '--sign', '--package', 'trusttunnel-client'],
    cwd,
  );
  assert.equal(parsed.root, resolve(cwd, 'repository'));
  assert.equal(parsed.siteDir, resolve(cwd, 'site-output'));
  assert.equal(parsed.sign, true);
  assert.equal(parsed.packageName, 'trusttunnel-client');
  assert.deepEqual(
    packages
      .filter((pkg) => !parsed.packageName || pkg.name === parsed.packageName)
      .map((pkg) => pkg.name),
    ['trusttunnel-client'],
  );

  for (const flag of ['--root', '--site', '--package']) {
    assert.throws(() => parseArgs([flag], cwd), (error) => {
      assert.equal(error.message, `${flag} needs a value`);
      return true;
    });
  }

  assert.throws(() => parseArgs(['--unknown'], cwd), (error) => {
    assert.equal(error.message, 'unknown argument: --unknown');
    return true;
  });

  assert.throws(() => parseArgs(['--package', 'unknown-package'], cwd), (error) => {
    assert.equal(error.message, 'unknown package: unknown-package');
    return true;
  });
});

test('cli_publish_flags', () => {
  const cwd = join(root, 'scripts');
  assert.deepEqual(parseArgs([], cwd), {
    root: cwd,
    siteDir: null,
    sign: false,
    packageName: null,
    publish: false,
    force: false,
    resultFile: null,
  });

  const published = parseArgs(['--publish', '--sign'], cwd);
  assert.equal(published.publish, true);
  assert.equal(published.sign, true);

  const forced = parseArgs(['--force'], cwd);
  assert.equal(forced.force, true);

  const withResult = parseArgs(['--result', 'out.json'], cwd);
  assert.equal(withResult.resultFile, resolve(cwd, 'out.json'));

  for (const flag of ['--root', '--site', '--package', '--result']) {
    assert.throws(() => parseArgs([flag], cwd), (error) => {
      assert.equal(error.message, `${flag} needs a value`);
      return true;
    });
  }

  assert.throws(() => parseArgs(['--unknown'], cwd), (error) => {
    assert.equal(error.message, 'unknown argument: --unknown');
    return true;
  });

  assert.throws(
    () => parseArgs(['--package', 'trusttunnel', '--publish', '--sign'], cwd),
    (error) => {
      assert.ok(error.message.includes('--package'), error.message);
      assert.ok(error.message.includes('--publish'), error.message);
      return true;
    },
  );

  assert.throws(() => parseArgs(['--publish'], cwd), (error) => {
    assert.ok(error.message.includes('--publish'), error.message);
    assert.ok(error.message.includes('--sign'), error.message);
    return true;
  });
});

test('state_versions_file', () => {
  const directory = makeTempDir();
  try {
    assert.deepEqual(readVersionsState(directory), {});

    const state = {
      'trusttunnel-client': { version: '1.3.0', revision: 1 },
      trusttunnel: { version: '1.3.1', revision: 2 },
    };
    writeVersionsState(directory, state);
    const contents = readFileSync(join(directory, 'versions.json'), 'utf8');
    assert.equal(
      contents,
      `${JSON.stringify(
        {
          trusttunnel: { version: '1.3.1', revision: 2 },
          'trusttunnel-client': { version: '1.3.0', revision: 1 },
        },
        null,
        2,
      )}\n`,
    );
    assert.ok(contents.endsWith('\n'));
    assert.equal(contents.includes('\t'), false);
    assert.deepEqual(readVersionsState(directory), state);

    writeFileSync(join(directory, 'versions.json'), '{not json');
    assert.throws(() => readVersionsState(directory), (error) => {
      assert.ok(error.message.includes('versions.json'), error.message);
      return true;
    });

    const invalidCases = [
      {
        content: { 'unknown-package': { version: '1.3.0', revision: 1 } },
        expected: 'unknown-package',
      },
      {
        content: { trusttunnel: { version: '1.3', revision: 1 } },
        expected: 'version',
      },
      {
        content: { trusttunnel: { version: '1.3.0', revision: 1.5 } },
        expected: 'revision',
      },
      {
        content: { trusttunnel: { version: '1.3.0', revision: 0 } },
        expected: 'revision',
      },
    ];
    for (const invalid of invalidCases) {
      writeFileSync(
        join(directory, 'versions.json'),
        JSON.stringify(invalid.content),
      );
      assert.throws(
        () => readVersionsState(directory),
        (error) => {
          assert.ok(error.message.includes(invalid.expected), error.message);
          return true;
        },
      );
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('state_assets_file', () => {
  const directory = makeTempDir();
  try {
    assert.deepEqual(readAssetsState(directory), {});

    const digestX86 = 'a'.repeat(64);
    const digestArm = 'b'.repeat(64);
    const state = {
      'trusttunnel-client-1.3.0-1.x86_64.rpm': digestArm,
      'trusttunnel-1.3.1-1.x86_64.rpm': digestX86,
    };
    writeAssetsState(directory, state);
    const contents = readFileSync(join(directory, 'assets.json'), 'utf8');
    assert.equal(
      contents,
      `${JSON.stringify(
        {
          'trusttunnel-1.3.1-1.x86_64.rpm': digestX86,
          'trusttunnel-client-1.3.0-1.x86_64.rpm': digestArm,
        },
        null,
        2,
      )}\n`,
    );
    assert.ok(contents.endsWith('\n'));
    assert.equal(contents.includes('\t'), false);
    assert.deepEqual(readAssetsState(directory), state);

    writeFileSync(join(directory, 'assets.json'), '{not json');
    assert.throws(() => readAssetsState(directory), (error) => {
      assert.ok(error.message.includes('assets.json'), error.message);
      return true;
    });

    writeFileSync(
      join(directory, 'assets.json'),
      JSON.stringify({ 'unknown-1.3.0-1.x86_64.rpm': digestX86 }),
    );
    assert.throws(() => readAssetsState(directory), (error) => {
      assert.ok(error.message.includes('unknown-1.3.0-1.x86_64.rpm'), error.message);
      return true;
    });

    writeFileSync(
      join(directory, 'assets.json'),
      JSON.stringify({ 'trusttunnel-1.3.1-1.x86_64.rpm': 'not-a-digest' }),
    );
    assert.throws(() => readAssetsState(directory), (error) => {
      assert.ok(error.message.includes('digest'), error.message);
      assert.ok(error.message.includes('trusttunnel-1.3.1-1.x86_64.rpm'), error.message);
      return true;
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('write_result_file', () => {
  const directory = makeTempDir();
  try {
    const resultPath = join(directory, 'nested', 'results', 'result.json');
    const result = {
      published: false,
      packages: { trusttunnel: { status: 'unchanged', errors: [] } },
      errors: [],
    };
    writeResultFile(resultPath, result);
    const contents = readFileSync(resultPath, 'utf8');
    assert.equal(
      contents,
      `${JSON.stringify(
        {
          errors: [],
          packages: { trusttunnel: { errors: [], status: 'unchanged' } },
          published: false,
        },
        null,
        2,
      )}\n`,
    );
    assert.ok(contents.endsWith('\n'));
    assert.deepEqual(JSON.parse(contents), result);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('fetch_latest_release_request', async () => {
  const pkg = packages[0];
  const release = { tag_name: 'v1.3.1', assets: [{ name: 'asset.tar.gz' }] };
  const expectedUrl = `https://api.github.com/repos/${pkg.upstreamRepo}/releases/latest`;

  const mock = makeFetch(() => jsonResponse(release));
  const result = await fetchLatestRelease(pkg, mock.fetchImpl);
  assert.deepEqual(result, release);
  assert.equal(mock.requests.length, 1);
  const request = mock.requests[0];
  assert.equal(request.method, 'GET');
  assert.equal(request.url, expectedUrl);
  assert.equal(request.headers.Accept, 'application/vnd.github+json');
  assert.equal(request.headers['User-Agent'], 'trusttunnel-rpm');
  assert.equal('Authorization' in request.headers, false);

  const tokenMock = makeFetch(() => jsonResponse(release));
  await fetchLatestRelease(pkg, tokenMock.fetchImpl, 'secret-token');
  assert.equal(tokenMock.requests[0].headers.Authorization, 'Bearer secret-token');

  const failing = makeFetch(() => jsonResponse({ message: 'failure' }, 500));
  await assert.rejects(
    () => fetchLatestRelease(pkg, failing.fetchImpl),
    (error) => {
      assert.match(error.message, /500/);
      assert.ok(error.message.includes(expectedUrl), error.message);
      return true;
    },
  );
});

test('download_upstream_asset', async () => {
  const directory = makeTempDir();
  try {
    const url = 'https://example.test/releases/trusttunnel_client-v1.3.0-linux-x86_64.tar.gz';
    const bytes = Buffer.from('upstream-archive-bytes');
    const mock = makeFetch(() => bytesResponse(bytes));
    const destPath = join(directory, 'nested', 'downloads', 'asset.tar.gz');
    await downloadUpstream(url, destPath, mock.fetchImpl);
    assert.deepEqual(readFileSync(destPath), bytes);
    assert.equal(mock.requests.length, 1);
    assert.equal(mock.requests[0].url, url);
    assert.equal(mock.requests[0].method, 'GET');
    assert.equal('Authorization' in mock.requests[0].headers, false);

    const tokenMock = makeFetch(() => bytesResponse(bytes));
    const tokenDest = join(directory, 'with-token', 'asset.tar.gz');
    await downloadUpstream(url, tokenDest, tokenMock.fetchImpl, 'token-123');
    assert.equal(tokenMock.requests[0].headers.Authorization, 'Bearer token-123');
    assert.deepEqual(readFileSync(tokenDest), bytes);

    const failing = makeFetch(() => jsonResponse('not found', 404));
    await assert.rejects(
      () => downloadUpstream(url, join(directory, 'missing', 'asset.tar.gz'), failing.fetchImpl),
      (error) => {
        assert.match(error.message, /404/);
        assert.ok(error.message.includes(url), error.message);
        return true;
      },
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('verify_sha256', async () => {
  const directory = makeTempDir();
  try {
    const filePath = join(directory, 'asset.bin');
    writeFileSync(filePath, 'verified content');
    const actual = createHash('sha256').update('verified content').digest('hex');

    const result = await verifySha256(filePath, `sha256:${actual}`);
    assert.equal(result, actual);

    const wrong = '0'.repeat(64);
    await assert.rejects(
      () => verifySha256(filePath, `sha256:${wrong}`),
      (error) => {
        assert.match(error.message, /SHA-256 mismatch/);
        assert.ok(error.message.includes(filePath), error.message);
        assert.ok(error.message.includes(`expected sha256:${wrong}`), error.message);
        assert.ok(error.message.includes(`got sha256:${actual}`), error.message);
        assert.equal(error.message.includes('sha256:sha256:'), false);
        return true;
      },
    );

    for (const digest of [undefined, null, '', 'sha256:not-a-digest', `sha256:${'A'.repeat(64)}`]) {
      await assert.rejects(
        () => verifySha256(filePath, digest),
        /Invalid sha256 digest/,
      );
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('extract_tarball', { skip: !hasTar ? 'tar not on PATH' : false }, () => {
  const directory = makeTempDir();
  try {
    const sourceDir = join(directory, 'source');
    mkdirSync(sourceDir, { recursive: true });
    const topName = 'trusttunnel-v1.3.1-linux-x86_64';
    const topDir = layoutWithTopDirectory(sourceDir, topName, {
      trusttunnel_endpoint: '#!/bin/sh\nexit 0\n',
      'trusttunnel_endpoint.sig': 'dummy signature',
      LICENSE: 'Apache License 2.0\n',
    });
    assert.ok(existsSync(topDir));
    const archivePath = join(directory, 'trusttunnel.tar.gz');
    const archived = spawnSync('tar', ['-czf', archivePath, '-C', sourceDir, topName], {
      encoding: 'utf8',
    });
    assert.equal(archived.status, 0, archived.stderr);

    const destDir = join(directory, 'extracted');
    extractTarball(archivePath, destDir);
    assert.ok(existsSync(join(destDir, topName, 'trusttunnel_endpoint')));
    assert.ok(existsSync(join(destDir, topName, 'trusttunnel_endpoint.sig')));
    assert.ok(existsSync(join(destDir, topName, 'LICENSE')));

    const missingArchive = join(directory, 'missing.tar.gz');
    assert.throws(
      () => extractTarball(missingArchive, join(directory, 'missing-out')),
      (error) => {
        assert.ok(error.message.includes(missingArchive), error.message);
        return true;
      },
    );

    const brokenArchive = join(directory, 'broken.tar.gz');
    writeFileSync(brokenArchive, 'not a tarball');
    assert.throws(
      () => extractTarball(brokenArchive, join(directory, 'broken-out')),
      (error) => {
        assert.ok(error.message.includes(brokenArchive), error.message);
        return true;
      },
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('resolve_extracted', () => {
  const directory = makeTempDir();
  try {
    const binaryName = 'trusttunnel_endpoint';
    const topName = 'trusttunnel-v1.3.1-linux-x86_64';
    const complete = join(directory, 'complete');
    const top = layoutWithTopDirectory(complete, topName, {
      [binaryName]: '#!/bin/sh\nexit 0\n',
      [`${binaryName}.sig`]: 'dummy signature',
      LICENSE: 'Apache License 2.0\n',
      'README.txt': 'extra file',
    });
    assert.deepEqual(resolveExtracted(complete, binaryName), {
      binaryPath: join(top, binaryName),
      signaturePath: join(top, `${binaryName}.sig`),
      licensePath: join(top, 'LICENSE'),
    });

    const missingCases = [
      {
        name: 'missing-binary',
        files: { [`${binaryName}.sig`]: 'sig', LICENSE: 'license' },
        expected: binaryName,
      },
      {
        name: 'missing-signature',
        files: { [binaryName]: 'binary', LICENSE: 'license' },
        expected: `${binaryName}.sig`,
      },
      {
        name: 'missing-license',
        files: { [binaryName]: 'binary', [`${binaryName}.sig`]: 'sig' },
        expected: 'LICENSE',
      },
    ];
    for (const testCase of missingCases) {
      const base = join(directory, testCase.name);
      layoutWithTopDirectory(base, topName, testCase.files);
      assert.throws(
        () => resolveExtracted(base, binaryName),
        (error) => {
          assert.ok(error.message.includes(testCase.expected), error.message);
          return true;
        },
      );
    }

    const noTopLevel = join(directory, 'no-top-level');
    mkdirSync(noTopLevel, { recursive: true });
    assert.throws(
      () => resolveExtracted(noTopLevel, binaryName),
      (error) => {
        assert.match(error.message, /top-level directory/);
        assert.ok(error.message.includes(noTopLevel), error.message);
        return true;
      },
    );

    const twoTopLevel = join(directory, 'two-top-level');
    mkdirSync(join(twoTopLevel, 'first-dir'), { recursive: true });
    mkdirSync(join(twoTopLevel, 'second-dir'), { recursive: true });
    assert.throws(
      () => resolveExtracted(twoTopLevel, binaryName),
      (error) => {
        assert.match(error.message, /top-level directory/);
        assert.ok(error.message.includes('first-dir'), error.message);
        assert.ok(error.message.includes('second-dir'), error.message);
        return true;
      },
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('verify_upstream_signature', { skip: !hasGpg ? 'gpg not on PATH' : false }, () => {
  const directory = makeTempDir();
  const gnupgHome = join(directory, 'gnupg');
  mkdirSync(gnupgHome, { recursive: true });
  chmodSync(gnupgHome, 0o700);
  const env = { ...process.env, GNUPGHOME: gnupgHome };
  try {
    const artifactPath = join(directory, 'trusttunnel_endpoint');
    writeFileSync(artifactPath, '#!/bin/sh\nexit 0\n');

    const generated = spawnSync(
      'gpg',
      [
        '--batch',
        '--passphrase',
        '',
        '--quick-generate-key',
        'TrustTunnel Upstream Test <upstream-test@example.invalid>',
        'rsa4096',
        'sign',
        '0',
      ],
      { encoding: 'utf8', env },
    );
    assert.equal(generated.status, 0, `gpg key generation failed: ${generated.stderr ?? ''}`);

    const listed = spawnSync('gpg', ['--batch', '--with-colons', '--list-keys'], {
      encoding: 'utf8',
      env,
    });
    assert.equal(listed.status, 0, `gpg key listing failed: ${listed.stderr ?? ''}`);
    const fingerprintLine = (listed.stdout ?? '')
      .split(/\r?\n/)
      .find((line) => line.startsWith('fpr:'));
    assert.ok(fingerprintLine, 'gpg key listing missing fingerprint');
    const fingerprint = fingerprintLine.split(':')[9].toUpperCase();

    const signaturePath = join(directory, 'trusttunnel_endpoint.sig');
    const signed = spawnSync(
      'gpg',
      [
        '--batch',
        '--yes',
        '--local-user',
        fingerprint,
        '--armor',
        '--detach-sign',
        '--output',
        signaturePath,
        artifactPath,
      ],
      { encoding: 'utf8', env },
    );
    assert.equal(signed.status, 0, `gpg signing failed: ${signed.stderr ?? ''}`);

    const keyPath = join(directory, 'upstream-key.asc');
    const exported = spawnSync('gpg', ['--batch', '--armor', '--export', fingerprint], {
      encoding: 'utf8',
      env,
    });
    assert.equal(exported.status, 0, `gpg export failed: ${exported.stderr ?? ''}`);
    writeFileSync(keyPath, exported.stdout);

    verifyUpstreamSignature({ binaryPath: artifactPath, signaturePath, keyPath, fingerprint });

    const wrongFingerprint = '0123456789ABCDEF0123456789ABCDEF01234567';
    assert.throws(
      () =>
        verifyUpstreamSignature({
          binaryPath: artifactPath,
          signaturePath,
          keyPath,
          fingerprint: wrongFingerprint,
        }),
      (error) => {
        assert.ok(error.message.includes(wrongFingerprint), error.message);
        assert.ok(error.message.includes(fingerprint), error.message);
        return true;
      },
    );

    const tamperedPath = join(directory, 'tampered');
    writeFileSync(tamperedPath, 'tampered content');
    assert.throws(
      () =>
        verifyUpstreamSignature({
          binaryPath: tamperedPath,
          signaturePath,
          keyPath,
          fingerprint,
        }),
      (error) => {
        assert.match(error.message, /signature verification/i);
        return true;
      },
    );

    const missingKeyPath = join(directory, 'missing-key.asc');
    assert.throws(
      () =>
        verifyUpstreamSignature({
          binaryPath: artifactPath,
          signaturePath,
          keyPath: missingKeyPath,
          fingerprint,
        }),
      (error) => {
        assert.match(error.message, /key import/i);
        assert.ok(error.message.includes(missingKeyPath), error.message);
        return true;
      },
    );
  } finally {
    spawnSync('gpgconf', ['--kill', 'all'], { env: { ...process.env, GNUPGHOME: gnupgHome } });
    rmSync(directory, { recursive: true, force: true });
  }
});

const upstreamAssetPrefix = {
  trusttunnel: 'trusttunnel',
  'trusttunnel-client': 'trusttunnel_client',
};

function sha256Digest(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function makeUpstreamArchive(directory, pkg, version, arch, assetName) {
  const topName = `${pkg.binary}-v${version}-linux-${arch}`;
  const sourceRoot = join(directory, 'archive-sources', `${pkg.name}-${version}-${arch}`);
  const topDir = join(sourceRoot, topName);
  mkdirSync(topDir, { recursive: true });
  writeFileSync(join(topDir, pkg.binary), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(topDir, `${pkg.binary}.sig`), 'dummy signature\n');
  writeFileSync(join(topDir, 'LICENSE'), 'Apache License 2.0\n');
  const archivePath = join(directory, 'archives', assetName);
  mkdirSync(dirname(archivePath), { recursive: true });
  const archived = spawnSync('tar', ['-czf', archivePath, '-C', sourceRoot, topName], {
    encoding: 'utf8',
  });
  assert.equal(archived.status, 0, `tar failed for ${assetName}: ${archived.stderr ?? ''}`);
  return readFileSync(archivePath);
}

function createMockUpstreams(configs = {}, directory) {
  const requests = [];
  const downloads = new Map();
  const releases = new Map();
  const downloadPrefix = 'https://example.test/downloads/';

  function buildRelease(pkg) {
    if (releases.has(pkg.name)) {
      return releases.get(pkg.name);
    }
    const options = configs[pkg.name] ?? {};
    const version = options.version ?? '1.3.1';
    const tag = options.tag ?? `v${version}`;
    const arches = options.arches ?? ['x86_64', 'aarch64'];
    const assets = [];
    for (const arch of arches) {
      const assetName = `${upstreamAssetPrefix[pkg.name]}-v${version}-linux-${arch}.tar.gz`;
      let bytes;
      if (options.downloadBytes?.[arch] !== undefined) {
        bytes = Buffer.from(options.downloadBytes[arch]);
      } else if (options.buildTarballs === false) {
        bytes = Buffer.from(`placeholder archive for ${assetName}`);
      } else {
        bytes = makeUpstreamArchive(directory, pkg, version, arch, assetName);
      }
      const asset = {
        name: assetName,
        browser_download_url: `${downloadPrefix}${assetName}`,
      };
      if (!(options.omitDigest ?? []).includes(arch)) {
        asset.digest = options.digestOverrides?.[arch] ?? sha256Digest(bytes);
      }
      assets.push(asset);
      if ((options.duplicateArches ?? []).includes(arch)) {
        assets.push({ ...asset });
      }
      downloads.set(asset.browser_download_url, bytes);
    }
    const release = { tag_name: tag, assets };
    releases.set(pkg.name, release);
    return release;
  }

  const fetchImpl = async (url, init = {}) => {
    const requestUrl = String(url);
    requests.push({
      url: requestUrl,
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
    });
    for (const pkg of packages) {
      if (requestUrl === `https://api.github.com/repos/${pkg.upstreamRepo}/releases/latest`) {
        const options = configs[pkg.name] ?? {};
        if (options.failRelease) {
          return jsonResponse({ message: 'release failure' }, 500);
        }
        return jsonResponse(buildRelease(pkg));
      }
    }
    if (downloads.has(requestUrl)) {
      return bytesResponse(downloads.get(requestUrl));
    }
    return jsonResponse({ message: 'not found' }, 404);
  };

  return { fetchImpl, requests };
}

function captureStream() {
  const chunks = [];
  return {
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
    text() {
      return chunks.join('');
    },
  };
}

function makeRecordingTempDir() {
  const created = [];
  const makeTempDir = (parent, prefix) => {
    mkdirSync(parent, { recursive: true });
    const directory = mkdtempSync(join(parent, prefix));
    created.push(directory);
    return directory;
  };
  return { created, makeTempDir };
}

function cleanupDirectories(paths) {
  for (const path of paths) {
    rmSync(path, { recursive: true, force: true });
  }
}

function stopGnupg(gnupgHome) {
  spawnSync('gpgconf', ['--kill', 'all'], {
    env: { ...process.env, GNUPGHOME: gnupgHome },
  });
  rmSync(gnupgHome, { recursive: true, force: true });
}

function generateEphemeralSigningKey(directory) {
  const gnupgHome = join(directory, 'signing-keyring');
  mkdirSync(gnupgHome, { recursive: true });
  chmodSync(gnupgHome, 0o700);
  const env = { ...process.env, GNUPGHOME: gnupgHome };
  const generated = spawnSync(
    'gpg',
    [
      '--batch',
      '--passphrase',
      '',
      '--quick-generate-key',
      'TrustTunnel Repo Test <repo-test@example.invalid>',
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
  const listed = spawnSync('gpg', ['--batch', '--with-colons', '--list-secret-keys'], {
    encoding: 'utf8',
    env,
  });
  assert.equal(listed.status, 0, `gpg key listing failed: ${listed.stderr ?? ''}`);
  const fingerprintLine = (listed.stdout ?? '')
    .split(/\r?\n/)
    .find((line) => line.startsWith('fpr:'));
  assert.ok(fingerprintLine, 'gpg key listing missing fingerprint');
  const fingerprint = fingerprintLine.split(':')[9].toUpperCase();
  const exported = spawnSync(
    'gpg',
    [
      '--batch',
      '--yes',
      '--pinentry-mode',
      'loopback',
      '--passphrase',
      '',
      '--armor',
      '--export-secret-keys',
      fingerprint,
    ],
    { encoding: 'utf8', env },
  );
  assert.equal(exported.status, 0, `gpg secret key export failed: ${exported.stderr ?? ''}`);
  return { gnupgHome, fingerprint, privateKey: exported.stdout };
}

function listRpmFiles(directory) {
  if (!existsSync(directory)) {
    return [];
  }
  return readdirSync(directory).filter((name) => name.endsWith('.rpm'));
}

test('build_local_builds_all_arches', { skip: !hasBuildTools }, async () => {
  const directory = makeTempDir();
  try {
    const outputDir = join(directory, 'output');
    const workDir = join(directory, 'work');
    const mock = createMockUpstreams({}, directory);
    const signatureCalls = [];
    const verifySignature = (call) => {
      signatureCalls.push(call);
    };
    const { results, errors } = await buildLocal({
      root,
      packageName: 'trusttunnel',
      outputDir,
      workDir,
      fetchImpl: mock.fetchImpl,
      verifySignature,
      warn: () => {},
    });
    assert.deepEqual(errors, []);
    assert.equal(results.length, 1);
    const result = results[0];
    assert.equal(result.name, 'trusttunnel');
    assert.equal(result.version, '1.3.1');
    assert.equal(result.revision, 1);
    assert.deepEqual(result.rpms.map((rpm) => rpm.arch), ['x86_64', 'aarch64']);
    assert.deepEqual(result.rpms.map((rpm) => rpm.assetName), [
      'trusttunnel-1.3.1-1.x86_64.rpm',
      'trusttunnel-1.3.1-1.aarch64.rpm',
    ]);
    for (const rpm of result.rpms) {
      assert.equal(rpm.rpmPath, join(outputDir, rpm.assetName));
      assert.ok(existsSync(rpm.rpmPath), `missing built rpm ${rpm.rpmPath}`);
      assert.equal(rpm.digest, sha256Hex(readFileSync(rpm.rpmPath)));
    }
    assert.equal(signatureCalls.length, 2);
    for (const call of signatureCalls) {
      assert.equal(call.keyPath, join(root, 'pgp', 'upstream-release.asc'));
      assert.equal(call.fingerprint, '28645AC9776EC4C00BCE2AFC0FE641E7235E2EC6');
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('build_local_package_filter', { skip: !hasBuildTools }, async () => {
  const directory = makeTempDir();
  try {
    const outputDir = join(directory, 'output');
    const workDir = join(directory, 'work');
    const mock = createMockUpstreams({}, directory);
    const { results, errors } = await buildLocal({
      root,
      packageName: 'trusttunnel-client',
      outputDir,
      workDir,
      fetchImpl: mock.fetchImpl,
      verifySignature: () => {},
      warn: () => {},
    });
    assert.deepEqual(errors, []);
    assert.equal(results.length, 1);
    assert.equal(results[0].name, 'trusttunnel-client');
    assert.equal(
      mock.requests.some(
        (request) =>
          request.url === 'https://api.github.com/repos/TrustTunnel/TrustTunnel/releases/latest',
      ),
      false,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('build_local_skips_missing_arch', { skip: !hasBuildTools }, async () => {
  const directory = makeTempDir();
  try {
    const outputDir = join(directory, 'output');
    const workDir = join(directory, 'work');
    const mock = createMockUpstreams(
      { trusttunnel: { arches: ['x86_64'] } },
      directory,
    );
    const warnings = [];
    const { results, errors } = await buildLocal({
      root,
      packageName: 'trusttunnel',
      outputDir,
      workDir,
      fetchImpl: mock.fetchImpl,
      verifySignature: () => {},
      warn: (message) => warnings.push(String(message)),
    });
    assert.deepEqual(errors, []);
    assert.equal(results.length, 1);
    assert.deepEqual(results[0].rpms.map((rpm) => rpm.arch), ['x86_64']);
    assert.ok(
      warnings.some((warning) => warning.includes('trusttunnel') && warning.includes('aarch64')),
      warnings.join('\n'),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('build_local_fails_with_no_usable_arches', async () => {
  const directory = makeTempDir();
  try {
    const outputDir = join(directory, 'output');
    const workDir = join(directory, 'work');
    const mock = createMockUpstreams(
      { trusttunnel: { arches: [], buildTarballs: false } },
      directory,
    );
    const warnings = [];
    const { results, errors } = await buildLocal({
      root,
      packageName: 'trusttunnel',
      outputDir,
      workDir,
      fetchImpl: mock.fetchImpl,
      verifySignature: () => {},
      warn: (message) => warnings.push(String(message)),
    });
    assert.equal(results.length, 0);
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes('trusttunnel'), errors[0]);
    assert.ok(errors[0].includes('No usable architectures'), errors[0]);
    const warningText = warnings.join('\n');
    assert.ok(warningText.includes('x86_64'), warningText);
    assert.ok(warningText.includes('aarch64'), warningText);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('build_local_fails_on_bad_tag', async () => {
  const directory = makeTempDir();
  try {
    const outputDir = join(directory, 'output');
    const workDir = join(directory, 'work');
    const mock = createMockUpstreams(
      { trusttunnel: { tag: '1.3.0', buildTarballs: false } },
      directory,
    );
    const { results, errors } = await buildLocal({
      root,
      packageName: 'trusttunnel',
      outputDir,
      workDir,
      fetchImpl: mock.fetchImpl,
      verifySignature: () => {},
      warn: () => {},
    });
    assert.equal(results.length, 0);
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes('trusttunnel'), errors[0]);
    assert.ok(errors[0].includes('Invalid upstream tag'), errors[0]);
    assert.equal(
      mock.requests.some((request) => request.url.includes('/downloads/')),
      false,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('build_local_fails_on_missing_digest', async () => {
  const directory = makeTempDir();
  try {
    const outputDir = join(directory, 'output');
    const workDir = join(directory, 'work');
    const mock = createMockUpstreams(
      { trusttunnel: { omitDigest: ['x86_64'], buildTarballs: false } },
      directory,
    );
    const { results, errors } = await buildLocal({
      root,
      packageName: 'trusttunnel',
      outputDir,
      workDir,
      fetchImpl: mock.fetchImpl,
      verifySignature: () => {},
      warn: () => {},
    });
    assert.equal(results.length, 0);
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes('trusttunnel'), errors[0]);
    assert.ok(errors[0].includes('x86_64'), errors[0]);
    assert.ok(errors[0].includes('Invalid sha256 digest'), errors[0]);
    assert.equal(
      mock.requests.some((request) => request.url.includes('/downloads/')),
      false,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('build_local_rejects_duplicate_arch_assets', async () => {
  const directory = makeTempDir();
  try {
    const outputDir = join(directory, 'output');
    const workDir = join(directory, 'work');
    const mock = createMockUpstreams(
      { trusttunnel: { duplicateArches: ['x86_64'], buildTarballs: false } },
      directory,
    );
    const { results, errors } = await buildLocal({
      root,
      packageName: 'trusttunnel',
      outputDir,
      workDir,
      fetchImpl: mock.fetchImpl,
      verifySignature: () => {},
      warn: () => {},
    });
    assert.equal(results.length, 0);
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes('trusttunnel'), errors[0]);
    assert.ok(errors[0].includes('Multiple upstream assets'), errors[0]);
    assert.equal(
      mock.requests.some((request) => request.url.includes('/downloads/')),
      false,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('build_local_fails_on_digest_mismatch', async () => {
  const directory = makeTempDir();
  try {
    const outputDir = join(directory, 'output');
    const workDir = join(directory, 'work');
    const expectedDigest = sha256Digest('expected bytes');
    const mock = createMockUpstreams(
      {
        trusttunnel: {
          buildTarballs: false,
          digestOverrides: { x86_64: expectedDigest, aarch64: expectedDigest },
          downloadBytes: {
            x86_64: Buffer.from('different bytes'),
            aarch64: Buffer.from('different bytes'),
          },
        },
      },
      directory,
    );
    const signatureCalls = [];
    const { results, errors } = await buildLocal({
      root,
      packageName: 'trusttunnel',
      outputDir,
      workDir,
      fetchImpl: mock.fetchImpl,
      verifySignature: (call) => signatureCalls.push(call),
      warn: () => {},
    });
    assert.equal(results.length, 0);
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes('trusttunnel'), errors[0]);
    assert.ok(errors[0].includes('x86_64'), errors[0]);
    assert.ok(errors[0].includes('SHA-256 mismatch'), errors[0]);
    assert.equal(signatureCalls.length, 0);
    assert.deepEqual(listRpmFiles(outputDir), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('build_local_fails_on_signature_failure', { skip: !hasTar }, async () => {
  const directory = makeTempDir();
  try {
    const outputDir = join(directory, 'output');
    const workDir = join(directory, 'work');
    const mock = createMockUpstreams({}, directory);
    const { results, errors } = await buildLocal({
      root,
      packageName: 'trusttunnel',
      outputDir,
      workDir,
      fetchImpl: mock.fetchImpl,
      verifySignature: () => {
        throw new Error('signature verification failed');
      },
      warn: () => {},
    });
    assert.equal(results.length, 0);
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes('trusttunnel'), errors[0]);
    assert.ok(errors[0].includes('x86_64'), errors[0]);
    assert.match(errors[0], /signature/i);
    assert.deepEqual(listRpmFiles(outputDir), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test(
  'build_local_fails_on_package_signature_verification',
  { skip: !hasPackageSignTools },
  async () => {
    const directory = makeTempDir();
    let signingKey = null;
    try {
      signingKey = generateEphemeralSigningKey(directory);
      const outputDir = join(directory, 'output');
      const workDir = join(directory, 'work');
      const mock = createMockUpstreams({}, directory);
      const { results, errors } = await buildLocal({
        root,
        packageName: 'trusttunnel',
        outputDir,
        workDir,
        fetchImpl: mock.fetchImpl,
        verifySignature: () => {},
        signer: { keyId: signingKey.fingerprint, gnupgHome: signingKey.gnupgHome },
        publicKeyPath: join(root, 'pgp', 'upstream-release.asc'),
        warn: () => {},
      });
      assert.equal(results.length, 0);
      assert.equal(errors.length, 1);
      assert.ok(errors[0].includes('trusttunnel'), errors[0]);
      assert.ok(errors[0].includes('x86_64'), errors[0]);
      assert.match(errors[0], /signature/i);
      assert.deepEqual(listRpmFiles(outputDir), []);
    } finally {
      if (signingKey) {
        stopGnupg(signingKey.gnupgHome);
      }
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test('build_local_processes_packages_independently', { skip: !hasBuildTools }, async () => {
  const directory = makeTempDir();
  try {
    const outputDir = join(directory, 'output');
    const workDir = join(directory, 'work');
    const mock = createMockUpstreams(
      { 'trusttunnel-client': { failRelease: true } },
      directory,
    );
    const { results, errors } = await buildLocal({
      root,
      outputDir,
      workDir,
      fetchImpl: mock.fetchImpl,
      verifySignature: () => {},
      warn: () => {},
    });
    assert.equal(results.length, 1);
    assert.equal(results[0].name, 'trusttunnel');
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes('trusttunnel-client'), errors[0]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('main_local_unsigned_site', { skip: !hasUnsignedSiteTools }, async () => {
  const directory = makeTempDir();
  const recording = makeRecordingTempDir();
  try {
    const siteDir = join(directory, 'site');
    const mock = createMockUpstreams({}, directory);
    const stdout = captureStream();
    const stderr = captureStream();
    const code = await main(['--root', root, '--site', siteDir], {
      fetchImpl: mock.fetchImpl,
      verifySignature: () => {},
      makeTempDir: recording.makeTempDir,
      stdout,
      stderr,
    });
    assert.equal(code, 0, stderr.text());
    assert.equal(stderr.text(), '');
    const expectedRpms = [
      'trusttunnel-1.3.1-1.aarch64.rpm',
      'trusttunnel-1.3.1-1.x86_64.rpm',
      'trusttunnel-client-1.3.1-1.aarch64.rpm',
      'trusttunnel-client-1.3.1-1.x86_64.rpm',
    ];
    assert.deepEqual(
      readdirSync(siteDir)
        .filter((name) => name.endsWith('.rpm'))
        .sort(),
      expectedRpms,
    );
    assert.ok(existsSync(join(siteDir, 'repodata', 'repomd.xml')));
    assert.ok(existsSync(join(siteDir, 'trusttunnel.repo')));
    assert.ok(existsSync(join(siteDir, 'index.html')));
    assert.equal(existsSync(join(siteDir, 'keys', 'trusttunnel.asc')), false);
    assert.equal(existsSync(join(siteDir, 'repodata', 'repomd.xml.asc')), false);
    assert.equal(existsSync(join(siteDir, 'repodata', 'repomd.xml.sig')), false);
    const html = readFileSync(join(siteDir, 'index.html'), 'utf8');
    assert.ok(html.includes('Key fingerprint: <code></code>'));
    assert.ok(html.includes('<tr><td>trusttunnel</td><td>1.3.1-1</td></tr>'));
    assert.ok(html.includes('<tr><td>trusttunnel-client</td><td>1.3.1-1</td></tr>'));
    for (const created of recording.created) {
      assert.equal(existsSync(created), false, `temporary directory remains: ${created}`);
    }
    assert.doesNotThrow(() => verifySite(siteDir, null));
  } finally {
    cleanupDirectories(recording.created);
    rmSync(directory, { recursive: true, force: true });
  }
});

test('main_local_signed_site', { skip: !hasSignedSiteTools }, async () => {
  const directory = makeTempDir();
  const recording = makeRecordingTempDir();
  let signingKey = null;
  try {
    signingKey = generateEphemeralSigningKey(directory);
    const siteDir = join(directory, 'site');
    const mock = createMockUpstreams({}, directory);
    const stdout = captureStream();
    const stderr = captureStream();
    const code = await main(['--root', root, '--site', siteDir, '--sign'], {
      fetchImpl: mock.fetchImpl,
      verifySignature: () => {},
      privateKey: signingKey.privateKey,
      makeTempDir: recording.makeTempDir,
      stdout,
      stderr,
    });
    assert.equal(code, 0, stderr.text());
    assert.ok(existsSync(join(siteDir, 'keys', 'trusttunnel.asc')));
    assert.ok(existsSync(join(siteDir, 'repodata', 'repomd.xml.asc')));
    assert.equal(existsSync(join(siteDir, 'repodata', 'repomd.xml.sig')), false);
    const html = readFileSync(join(siteDir, 'index.html'), 'utf8');
    assert.ok(html.includes(signingKey.fingerprint), 'landing page missing signing fingerprint');
    for (const created of recording.created) {
      assert.equal(existsSync(created), false, `temporary directory remains: ${created}`);
    }
    assert.doesNotThrow(() =>
      verifySite(siteDir, join(siteDir, 'keys', 'trusttunnel.asc')),
    );
  } finally {
    cleanupDirectories(recording.created);
    if (signingKey) {
      stopGnupg(signingKey.gnupgHome);
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('main_local_signed_requires_private_key', async () => {
  const directory = makeTempDir();
  const recording = makeRecordingTempDir();
  try {
    const siteDir = join(directory, 'site');
    let fetchCalled = false;
    const fetchImpl = async () => {
      fetchCalled = true;
      throw new Error('fetch must not be called');
    };
    const stdout = captureStream();
    const stderr = captureStream();
    const code = await main(['--root', root, '--site', siteDir, '--sign'], {
      fetchImpl,
      verifySignature: () => {},
      privateKey: '',
      makeTempDir: recording.makeTempDir,
      stdout,
      stderr,
    });
    assert.equal(code, 1);
    assert.ok(stderr.text().includes('RPM_REPO_GPG_PRIVATE_KEY'), stderr.text());
    assert.equal(fetchCalled, false);
    assert.equal(existsSync(siteDir), false);
  } finally {
    cleanupDirectories(recording.created);
    rmSync(directory, { recursive: true, force: true });
  }
});

test('main_local_signed_rejects_public_only_key', { skip: !hasGpg }, async () => {
  const directory = makeTempDir();
  const recording = makeRecordingTempDir();
  try {
    const siteDir = join(directory, 'site');
    const privateKey = readFileSync(join(root, 'pgp', 'upstream-release.asc'), 'utf8');
    let fetchCalled = false;
    const fetchImpl = async () => {
      fetchCalled = true;
      throw new Error('fetch must not be called');
    };
    const stdout = captureStream();
    const stderr = captureStream();
    const code = await main(['--root', root, '--site', siteDir, '--sign'], {
      fetchImpl,
      verifySignature: () => {},
      privateKey,
      makeTempDir: recording.makeTempDir,
      stdout,
      stderr,
    });
    assert.equal(code, 1);
    assert.ok(stderr.text().includes('RPM_REPO_GPG_PRIVATE_KEY'), stderr.text());
    assert.match(stderr.text(), /no secret key/i);
    assert.equal(fetchCalled, false);
    assert.equal(existsSync(siteDir), false);
  } finally {
    cleanupDirectories(recording.created);
    rmSync(directory, { recursive: true, force: true });
  }
});

test('main_local_package_error_skips_site', async () => {
  const directory = makeTempDir();
  const recording = makeRecordingTempDir();
  try {
    const siteDir = join(directory, 'site');
    let assembleCalled = false;
    const stdout = captureStream();
    const stderr = captureStream();
    const code = await main(
      ['--root', root, '--site', siteDir, '--package', 'trusttunnel'],
      {
        fetchImpl: async () => jsonResponse({ tag_name: '1.3.0', assets: [] }),
        verifySignature: () => {},
        assembleSiteImpl: () => {
          assembleCalled = true;
          throw new Error('site assembly must not run');
        },
        makeTempDir: recording.makeTempDir,
        stdout,
        stderr,
      },
    );
    assert.equal(code, 1);
    assert.ok(stderr.text().includes('Invalid upstream tag'), stderr.text());
    assert.ok(stderr.text().includes('trusttunnel'), stderr.text());
    assert.equal(assembleCalled, false);
    assert.equal(existsSync(siteDir), false);
    for (const created of recording.created) {
      assert.equal(existsSync(created), false, `temporary directory remains: ${created}`);
    }
  } finally {
    cleanupDirectories(recording.created);
    rmSync(directory, { recursive: true, force: true });
  }
});

test(
  'main_local_site_verification_fails_before_move',
  { skip: !hasUnsignedSiteTools },
  async () => {
    const directory = makeTempDir();
    const recording = makeRecordingTempDir();
    try {
      const siteDir = join(directory, 'site');
      mkdirSync(siteDir, { recursive: true });
      const marker = join(siteDir, 'marker.txt');
      writeFileSync(marker, 'old site\n');
      const mock = createMockUpstreams({}, directory);
      const stdout = captureStream();
      const stderr = captureStream();
      const code = await main(['--root', root, '--site', siteDir], {
        fetchImpl: mock.fetchImpl,
        verifySignature: () => {},
        verifySiteImpl: () => {
          throw new Error('site verification failed: injected');
        },
        makeTempDir: recording.makeTempDir,
        stdout,
        stderr,
      });
      assert.equal(code, 1);
      assert.ok(
        stderr.text().includes('site verification failed: injected'),
        stderr.text(),
      );
      assert.equal(existsSync(marker), false);
      assert.equal(existsSync(siteDir), false);
      assert.equal(
        readdirSync(directory).some((name) => name.startsWith('.site-verify-')),
        false,
      );
      for (const created of recording.created) {
        assert.equal(existsSync(created), false, `temporary directory remains: ${created}`);
      }
    } finally {
      cleanupDirectories(recording.created);
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test('cli_exit_code_on_failure', () => {
  const result = spawnSync(
    process.execPath,
    [join(root, 'scripts', 'build-repo.js'), '--package', 'unknown'],
    { cwd: root, encoding: 'utf8' },
  );
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes('unknown package'), result.stderr);
});
