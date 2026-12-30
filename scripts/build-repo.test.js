import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keyPath, repoSlug } from './config.js';
import { packages, rpmFileName } from './packages.js';
import { buildRpm, signRpm } from './rpm.js';
import {
  buildLocal,
  collectRetained,
  downloadUpstream,
  extractTarball,
  fetchLatestRelease,
  main,
  parseArgs,
  planPackageWork,
  publishPackages,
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
const hasSignedSiteToolsWithoutTar = [
  'rpmbuild',
  'rpmsign',
  'rpm',
  'createrepo_c',
  'gpg',
  'gzip',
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

test('plan_package_work', () => {
  const pkg = packages[0];
  const version = '1.3.0';
  const expectedX86 = rpmFileName(pkg, version, pkg.revision, 'x86_64');
  const expectedArm = rpmFileName(pkg, version, pkg.revision, 'aarch64');

  assert.deepEqual(
    planPackageWork({
      pkg,
      version: '1.2.9',
      publishedEntry: { version, revision: 1 },
      existingAssets: [expectedX86, expectedArm],
    }),
    { status: 'skip', missingArches: [] },
  );

  assert.deepEqual(
    planPackageWork({
      pkg,
      version,
      publishedEntry: { version, revision: 2 },
      existingAssets: [rpmFileName(pkg, version, 2, 'x86_64')],
    }),
    { status: 'skip', missingArches: [] },
  );

  assert.deepEqual(
    planPackageWork({
      pkg,
      version,
      publishedEntry: { version, revision: 1 },
      existingAssets: [expectedArm, expectedX86],
    }),
    { status: 'unchanged', missingArches: [] },
  );

  assert.deepEqual(
    planPackageWork({
      pkg,
      version,
      publishedEntry: { version, revision: 1 },
      existingAssets: [expectedX86, rpmFileName(pkg, version, 2, 'aarch64')],
    }),
    { status: 'build', missingArches: ['aarch64'] },
  );

  assert.deepEqual(
    planPackageWork({
      pkg,
      version,
      publishedEntry: null,
      existingAssets: [],
    }),
    { status: 'build', missingArches: ['x86_64', 'aarch64'] },
  );

  assert.deepEqual(
    planPackageWork({
      pkg,
      version,
      publishedEntry: { version: '1.2.9', revision: 1 },
      existingAssets: [expectedX86, expectedArm],
    }),
    { status: 'build', missingArches: [] },
  );

  assert.deepEqual(
    planPackageWork({
      pkg: { ...pkg, revision: 2 },
      version,
      publishedEntry: { version, revision: 1 },
      existingAssets: [
        rpmFileName(pkg, version, 2, 'x86_64'),
        rpmFileName(pkg, version, 2, 'aarch64'),
      ],
    }),
    { status: 'build', missingArches: [] },
  );

  const reversedPkg = {
    ...pkg,
    arches: { aarch64: pkg.arches.aarch64, x86_64: pkg.arches.x86_64 },
  };
  assert.deepEqual(
    planPackageWork({
      pkg: reversedPkg,
      version,
      publishedEntry: null,
      existingAssets: [],
    }),
    { status: 'build', missingArches: ['aarch64', 'x86_64'] },
  );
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
  const exportedPublic = spawnSync(
    'gpg',
    ['--batch', '--yes', '--armor', '--export', fingerprint],
    { encoding: 'utf8', env },
  );
  assert.equal(
    exportedPublic.status,
    0,
    `gpg public key export failed: ${exportedPublic.stderr ?? ''}`,
  );
  const publicKeyPath = join(directory, 'repo-public.asc');
  writeFileSync(publicKeyPath, exportedPublic.stdout ?? '');
  return { gnupgHome, fingerprint, privateKey: exported.stdout, publicKeyPath };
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

function createMockStore({
  directory,
  upstreamConfigs = {},
  onRequest = null,
  uploadDigest = null,
  uploadFailure = null,
} = {}) {
  const upstream = createMockUpstreams(upstreamConfigs, directory);
  const requests = [];
  const uploads = [];
  const releases = [];
  const downloads = new Map();
  const apiBaseUrl = 'https://api.github.com';
  const uploadBaseUrl = 'https://uploads.github.com';
  const storeDownloadBase = 'https://example.test/store/';
  let nextReleaseId = 1;
  let nextAssetId = 1;

  function toPublicAsset(asset) {
    const result = {
      id: asset.id,
      name: asset.name,
      browser_download_url: asset.browser_download_url,
    };
    if (asset.digest !== undefined) {
      result.digest = asset.digest;
    }
    return result;
  }

  function toPublicRelease(release) {
    return {
      id: release.id,
      tag_name: release.tag_name,
      name: release.name,
      draft: false,
      prerelease: false,
      assets: release.assets.map(toPublicAsset),
    };
  }

  function findReleaseByTag(tag) {
    return releases.find((release) => release.tag_name === tag) ?? null;
  }

  function findReleaseById(id) {
    return releases.find((release) => release.id === id) ?? null;
  }

  const store = {
    requests,
    uploads,
    releases,
    downloads,
    addRelease(tag, name = tag) {
      let release = findReleaseByTag(tag);
      if (!release) {
        release = { id: nextReleaseId, tag_name: tag, name, assets: [] };
        nextReleaseId += 1;
        releases.push(release);
      }
      return release;
    },
    addAsset(tag, { name, digest, bytes } = {}) {
      const release = store.addRelease(tag);
      const buffer = bytes === undefined ? null : Buffer.from(bytes);
      const assetDigest = digest ?? (buffer ? sha256Digest(buffer) : undefined);
      const browserDownloadUrl = `${storeDownloadBase}${encodeURIComponent(name)}`;
      const asset = {
        id: nextAssetId,
        name,
        browser_download_url: browserDownloadUrl,
        ...(assetDigest === undefined ? {} : { digest: assetDigest }),
        bytes: buffer,
      };
      nextAssetId += 1;
      const existingIndex = release.assets.findIndex((item) => item.name === name);
      if (existingIndex !== -1) {
        release.assets.splice(existingIndex, 1, asset);
      } else {
        release.assets.push(asset);
      }
      if (buffer) {
        downloads.set(browserDownloadUrl, buffer);
      }
      return asset;
    },
    getRelease(tag) {
      return findReleaseByTag(tag);
    },
    getAsset(tag, name) {
      return findReleaseByTag(tag)?.assets.find((asset) => asset.name === name) ?? null;
    },
    getDownload(name) {
      return downloads.get(`${storeDownloadBase}${encodeURIComponent(name)}`) ?? null;
    },
  };

  function handleStoreRequest(request) {
    const url = new URL(request.url);
    const releasePrefix = `/repos/${repoSlug}/releases`;
    if (url.origin === apiBaseUrl && url.pathname === releasePrefix) {
      if (request.method === 'POST') {
        const body = JSON.parse(String(request.body ?? '{}'));
        const tag = body.tag_name;
        if (findReleaseByTag(tag)) {
          return jsonResponse({ message: 'already_exists' }, 422);
        }
        const release = store.addRelease(tag, body.name ?? tag);
        release.draft = false;
        release.prerelease = false;
        return jsonResponse(toPublicRelease(release), 201);
      }
      const perPage = Number(url.searchParams.get('per_page')) || 30;
      const page = Number(url.searchParams.get('page')) || 1;
      const start = (page - 1) * perPage;
      return jsonResponse(
        releases.slice(start, start + perPage).map(toPublicRelease),
      );
    }
    const tagPrefix = `${releasePrefix}/tags/`;
    if (url.origin === apiBaseUrl && url.pathname.startsWith(tagPrefix)) {
      const tag = decodeURIComponent(url.pathname.slice(tagPrefix.length));
      const release = findReleaseByTag(tag);
      if (!release) {
        return jsonResponse({ message: 'Not Found' }, 404);
      }
      return jsonResponse(toPublicRelease(release));
    }
    const releaseAssetsPrefix = `${releasePrefix}/`;
    if (
      (url.origin === apiBaseUrl || url.origin === uploadBaseUrl) &&
      url.pathname.startsWith(releaseAssetsPrefix) &&
      url.pathname.endsWith('/assets')
    ) {
      const middle = url.pathname.slice(
        releaseAssetsPrefix.length,
        -'/assets'.length,
      );
      if (/^\d+$/.test(middle)) {
        const release = findReleaseById(Number(middle));
        if (url.origin === uploadBaseUrl && request.method === 'POST') {
          const name = url.searchParams.get('name');
          const body = Buffer.from(request.body ?? []);
          uploads.push({
            releaseId: release?.id ?? null,
            name,
            bytes: body,
            url: request.url,
            method: request.method,
            headers: request.headers,
          });
          if (!release) {
            return jsonResponse({ message: 'Not Found' }, 404);
          }
          if (uploadFailure?.(name)) {
            return jsonResponse({ message: 'upload failed' }, 500);
          }
          if (release.assets.some((asset) => asset.name === name)) {
            return jsonResponse({ message: 'already_exists' }, 422);
          }
          const localDigest = sha256Digest(body);
          const responseDigest = uploadDigest?.(name, localDigest) ?? localDigest;
          const browserDownloadUrl = `${storeDownloadBase}${encodeURIComponent(name)}`;
          const asset = {
            id: nextAssetId,
            name,
            digest: responseDigest,
            browser_download_url: browserDownloadUrl,
            bytes: body,
          };
          nextAssetId += 1;
          release.assets.push(asset);
          downloads.set(browserDownloadUrl, body);
          return jsonResponse(toPublicAsset(asset), 201);
        }
        if (url.origin === apiBaseUrl && request.method === 'GET') {
          if (!release) {
            return jsonResponse({ message: 'Not Found' }, 404);
          }
          const perPage = Number(url.searchParams.get('per_page')) || 30;
          const page = Number(url.searchParams.get('page')) || 1;
          const start = (page - 1) * perPage;
          return jsonResponse(
            release.assets.slice(start, start + perPage).map(toPublicAsset),
          );
        }
      }
    }
    return null;
  }

  const fetchImpl = async (url, init = {}) => {
    const requestUrl = String(url);
    const request = {
      url: requestUrl,
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      body: init.body,
    };
    requests.push(request);
    if (onRequest) {
      await onRequest(request, store);
    }
    const handled = handleStoreRequest(request);
    if (handled) {
      return handled;
    }
    if (downloads.has(requestUrl)) {
      return bytesResponse(downloads.get(requestUrl));
    }
    return upstream.fetchImpl(url, init);
  };

  return { ...store, fetchImpl };
}

const endpointPkg = packages.find((pkg) => pkg.name === 'trusttunnel');
const clientPkg = packages.find((pkg) => pkg.name === 'trusttunnel-client');

function seedCompleteRelease(store, pkg, version = '1.3.1', revision = 1, digestHex) {
  const tag = `${pkg.name}-v${version}`;
  const digest = digestHex ?? sha256Hex(`${pkg.name}-${version}-${revision}`);
  for (const arch of Object.keys(pkg.arches)) {
    store.addAsset(tag, {
      name: rpmFileName(pkg, version, revision, arch),
      digest: `sha256:${digest}`,
    });
  }
}

function seedUnchangedPackage(store, versionsState, pkg, version = '1.3.1', revision = 1) {
  versionsState[pkg.name] = { version, revision };
  seedCompleteRelease(store, pkg, version, revision);
}

function sortJsonKeys(value) {
  if (Array.isArray(value)) {
    return value.map(sortJsonKeys);
  }
  if (value !== null && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortJsonKeys(value[key]);
    }
    return sorted;
  }
  return value;
}

function stateFileText(value) {
  return `${JSON.stringify(sortJsonKeys(value), null, 2)}\n`;
}

function versionsFileText(state) {
  const sorted = {};
  for (const name of Object.keys(state).sort()) {
    sorted[name] = {
      version: state[name].version,
      revision: state[name].revision,
    };
  }
  return `${JSON.stringify(sorted, null, 2)}\n`;
}

function assetsFileText(state) {
  const sorted = {};
  for (const name of Object.keys(state).sort()) {
    sorted[name] = state[name];
  }
  return `${JSON.stringify(sorted, null, 2)}\n`;
}

function createTempRoot({ versions, assets } = {}) {
  const tempRoot = makeTempDir('trusttunnel-rpm-publish-root-');
  for (const name of ['packaging', 'pgp', 'templates']) {
    cpSync(join(root, name), join(tempRoot, name), { recursive: true });
  }
  if (versions !== undefined) {
    writeFileSync(join(tempRoot, 'versions.json'), versionsFileText(versions));
  }
  if (assets !== undefined) {
    writeFileSync(join(tempRoot, 'assets.json'), assetsFileText(assets));
  }
  return tempRoot;
}

function buildSignedFixtureRpm({
  directory,
  tempRoot = root,
  pkg,
  version,
  revision = 1,
  arch = 'x86_64',
  signingKey,
}) {
  const fixtureDir = join(directory, 'rpm-fixture');
  mkdirSync(fixtureDir, { recursive: true });
  const binaryPath = join(fixtureDir, 'fake-binary');
  const licensePath = join(fixtureDir, 'LICENSE');
  if (!existsSync(binaryPath)) {
    writeFileSync(binaryPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(licensePath, 'Apache License 2.0\n');
  }
  const buildsDir = join(directory, 'rpm-builds');
  mkdirSync(buildsDir, { recursive: true });
  const workDir = mkdtempSync(join(buildsDir, `${pkg.name}-${version}-${arch}-`));
  const rpmPath = buildRpm({
    pkg,
    version,
    release: revision,
    arch,
    binaryPath,
    licensePath,
    rootDir: join(tempRoot, 'packaging', pkg.name, 'root'),
    workDir,
  });
  const env = { ...process.env, GNUPGHOME: signingKey.gnupgHome };
  signRpm(rpmPath, signingKey.fingerprint, env);
  const bytes = readFileSync(rpmPath);
  const assetName = rpmFileName(pkg, version, revision, arch);
  return {
    rpmPath,
    bytes,
    digest: sha256Hex(bytes),
    assetName,
  };
}

function seedSignedRetainedRelease(
  store,
  assetsState,
  directory,
  signingKey,
  pkg,
  version,
  revision = 1,
  arches = Object.keys(pkg.arches),
) {
  const entries = [];
  for (const arch of arches) {
    const built = buildSignedFixtureRpm({
      directory,
      pkg,
      version,
      revision,
      arch,
      signingKey,
    });
    store.addAsset(`${pkg.name}-v${version}`, {
      name: built.assetName,
      bytes: built.bytes,
    });
    assetsState[built.assetName] = built.digest;
    entries.push(built);
  }
  return entries;
}

function allStoreAssetsState(store) {
  const state = {};
  for (const release of store.releases) {
    for (const asset of release.assets) {
      if (typeof asset.digest === 'string' && asset.digest.startsWith('sha256:')) {
        state[asset.name] = asset.digest.slice('sha256:'.length);
      }
    }
  }
  return state;
}

test('publish_builds_uploads_and_records_state', { skip: !hasPackageSignTools }, async () => {
  const directory = makeTempDir();
  let signingKey = null;
  try {
    signingKey = generateEphemeralSigningKey(directory);
    const store = createMockStore({ directory });
    const outputDir = join(directory, 'output');
    const workDir = join(directory, 'work');
    const versionsState = {};
    const assetsState = {};
    const versionsFile = join(root, 'versions.json');
    const assetsFile = join(root, 'assets.json');
    const versionsBefore = existsSync(versionsFile) ? readFileSync(versionsFile, 'utf8') : null;
    const assetsBefore = existsSync(assetsFile) ? readFileSync(assetsFile, 'utf8') : null;
    const { packages: results, errors } = await publishPackages({
      root,
      versionsState,
      assetsState,
      outputDir,
      workDir,
      fetchImpl: store.fetchImpl,
      verifySignature: () => {},
      signer: { keyId: signingKey.fingerprint, gnupgHome: signingKey.gnupgHome },
      publicKeyPath: signingKey.publicKeyPath,
    });
    assert.deepEqual(errors, []);
    assert.equal(results.length, 2);
    for (const result of results) {
      assert.equal(result.status, 'published');
      assert.deepEqual(result.errors, []);
      assert.equal(result.version, '1.3.1');
      assert.equal(result.revision, 1);
      const pkg = packages.find((item) => item.name === result.name);
      assert.equal(result.rpms.length, Object.keys(pkg.arches).length);
      for (const rpm of result.rpms) {
        const expectedName = rpmFileName(pkg, '1.3.1', 1, rpm.arch);
        assert.equal(rpm.assetName, expectedName);
        assert.equal(rpm.rpmPath, join(outputDir, expectedName));
        assert.equal(rpm.digest, sha256Hex(readFileSync(rpm.rpmPath)));
        const stored = store.getAsset(`${pkg.name}-v1.3.1`, expectedName);
        assert.ok(stored, `store missing ${expectedName}`);
        assert.equal(stored.digest, `sha256:${rpm.digest}`);
        assert.equal(assetsState[expectedName], rpm.digest);
      }
    }
    assert.deepEqual(versionsState, {
      trusttunnel: { version: '1.3.1', revision: 1 },
      'trusttunnel-client': { version: '1.3.1', revision: 1 },
    });
    assert.equal(Object.keys(assetsState).length, 4);
    assert.equal(
      existsSync(versionsFile) ? readFileSync(versionsFile, 'utf8') : null,
      versionsBefore,
    );
    assert.equal(
      existsSync(assetsFile) ? readFileSync(assetsFile, 'utf8') : null,
      assetsBefore,
    );
  } finally {
    if (signingKey) {
      stopGnupg(signingKey.gnupgHome);
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('publish_build_failure_discards_built_arch', { skip: !hasPackageSignTools }, async () => {
  const directory = makeTempDir();
  let signingKey = null;
  try {
    signingKey = generateEphemeralSigningKey(directory);
    const store = createMockStore({
      directory,
      upstreamConfigs: {
        'trusttunnel-client': { tag: 'invalid', buildTarballs: false },
      },
    });
    const outputDir = join(directory, 'output');
    const workDir = join(directory, 'work');
    const versionsState = {};
    const assetsState = {};
    const { packages: results } = await publishPackages({
      root,
      versionsState,
      assetsState,
      outputDir,
      workDir,
      fetchImpl: store.fetchImpl,
      verifySignature: (call) => {
        if (call.binaryPath.includes('aarch64')) {
          throw new Error('injected upstream signature failure');
        }
      },
      signer: { keyId: signingKey.fingerprint, gnupgHome: signingKey.gnupgHome },
      publicKeyPath: signingKey.publicKeyPath,
    });
    const endpointResult = results.find((item) => item.name === endpointPkg.name);
    assert.equal(endpointResult.status, 'failed');
    assert.ok(endpointResult.errors.length >= 1);
    assert.ok(
      endpointResult.errors.some(
        (message) => message.includes(endpointPkg.name) && /signature/i.test(message),
      ),
      endpointResult.errors.join('\n'),
    );
    assert.equal(endpointResult.rpms.length, 0);
    assert.equal(store.uploads.length, 0);
    assert.deepEqual(assetsState, {});
    assert.deepEqual(listRpmFiles(outputDir), []);
  } finally {
    if (signingKey) {
      stopGnupg(signingKey.gnupgHome);
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('publish_state_update_when_assets_complete', async () => {
  const directory = makeTempDir();
  try {
    const store = createMockStore({
      directory,
      upstreamConfigs: {
        trusttunnel: { arches: [], buildTarballs: false },
        'trusttunnel-client': { buildTarballs: false },
      },
    });
    seedCompleteRelease(store, endpointPkg, '1.3.1', 1);
    const versionsState = { trusttunnel: { version: '1.3.0', revision: 1 } };
    seedUnchangedPackage(store, versionsState, clientPkg, '1.3.1', 1);
    const assetsState = {};
    const { packages: results, errors } = await publishPackages({
      root,
      versionsState,
      assetsState,
      outputDir: join(directory, 'output'),
      workDir: join(directory, 'work'),
      fetchImpl: store.fetchImpl,
      verifySignature: () => {},
    });
    const endpointResult = results.find((item) => item.name === endpointPkg.name);
    const clientResult = results.find((item) => item.name === clientPkg.name);
    assert.equal(endpointResult.status, 'published');
    assert.deepEqual(endpointResult.errors, []);
    assert.equal(clientResult.status, 'unchanged');
    assert.equal(store.uploads.length, 0);
    assert.equal(
      store.requests.some((request) => request.url.includes('/downloads/')),
      false,
    );
    const allMessages = [...errors, ...results.flatMap((item) => item.errors)];
    assert.equal(
      allMessages.some((message) => message.includes('No usable architectures')),
      false,
      allMessages.join('\n'),
    );
    assert.deepEqual(versionsState[endpointPkg.name], { version: '1.3.1', revision: 1 });
    assert.deepEqual(assetsState, {});
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('publish_packages_zero_usable_arches', async () => {
  const directory = makeTempDir();
  try {
    const store = createMockStore({
      directory,
      upstreamConfigs: {
        trusttunnel: { arches: [], buildTarballs: false },
        'trusttunnel-client': { buildTarballs: false },
      },
    });
    const versionsState = {};
    seedUnchangedPackage(store, versionsState, clientPkg, '1.3.1', 1);
    const assetsState = {};
    const warnings = [];
    const { packages: results } = await publishPackages({
      root,
      versionsState,
      assetsState,
      outputDir: join(directory, 'output'),
      workDir: join(directory, 'work'),
      fetchImpl: store.fetchImpl,
      verifySignature: () => {},
      warn: (message) => warnings.push(String(message)),
    });
    const endpointResult = results.find((item) => item.name === endpointPkg.name);
    const clientResult = results.find((item) => item.name === clientPkg.name);
    assert.equal(endpointResult.status, 'failed');
    assert.ok(
      endpointResult.errors.some(
        (message) =>
          message.includes(endpointPkg.name) && message.includes('No usable architectures'),
      ),
      endpointResult.errors.join('\n'),
    );
    assert.equal(clientResult.status, 'unchanged');
    const warningText = warnings.join('\n');
    assert.ok(warningText.includes(endpointPkg.name), warningText);
    assert.ok(warningText.includes('x86_64'), warningText);
    assert.ok(warningText.includes('aarch64'), warningText);
    assert.equal(store.uploads.length, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('publish_skips_older_version_after_store_check', async () => {
  const directory = makeTempDir();
  try {
    const upstreamConfigs = {
      trusttunnel: { version: '1.3.0', buildTarballs: false },
      'trusttunnel-client': { buildTarballs: false },
    };

    const store = createMockStore({ directory, upstreamConfigs });
    store.addAsset(`${endpointPkg.name}-v1.3.1`, {
      name: rpmFileName(endpointPkg, '1.3.1', 1, 'x86_64'),
      digest: `sha256:${'c'.repeat(64)}`,
    });
    const versionsState = { trusttunnel: { version: '1.3.1', revision: 1 } };
    seedUnchangedPackage(store, versionsState, clientPkg, '1.3.1', 1);
    const assetsState = {};
    const { packages: results } = await publishPackages({
      root,
      versionsState,
      assetsState,
      outputDir: join(directory, 'output'),
      workDir: join(directory, 'work'),
      fetchImpl: store.fetchImpl,
      verifySignature: () => {},
    });
    const endpointResult = results.find((item) => item.name === endpointPkg.name);
    assert.equal(endpointResult.status, 'skipped');
    assert.deepEqual(endpointResult.errors, []);
    assert.equal(store.uploads.length, 0);
    assert.deepEqual(versionsState[endpointPkg.name], { version: '1.3.1', revision: 1 });

    const wrongRevisionStore = createMockStore({ directory, upstreamConfigs });
    wrongRevisionStore.addAsset(`${endpointPkg.name}-v1.3.1`, {
      name: rpmFileName(endpointPkg, '1.3.1', 1, 'x86_64'),
      digest: `sha256:${'c'.repeat(64)}`,
    });
    const wrongRevisionVersions = {
      trusttunnel: { version: '1.3.1', revision: 2 },
    };
    seedUnchangedPackage(
      wrongRevisionStore,
      wrongRevisionVersions,
      clientPkg,
      '1.3.1',
      1,
    );
    const { packages: wrongRevisionResults } = await publishPackages({
      root,
      versionsState: wrongRevisionVersions,
      assetsState: {},
      outputDir: join(directory, 'output-2'),
      workDir: join(directory, 'work-2'),
      fetchImpl: wrongRevisionStore.fetchImpl,
      verifySignature: () => {},
    });
    const wrongRevisionEndpoint = wrongRevisionResults.find(
      (item) => item.name === endpointPkg.name,
    );
    assert.equal(wrongRevisionEndpoint.status, 'failed');
    assert.ok(
      wrongRevisionEndpoint.errors.some(
        (message) =>
          message.includes(endpointPkg.name) && message.includes('versions.json'),
      ),
      wrongRevisionEndpoint.errors.join('\n'),
    );
    assert.equal(wrongRevisionStore.uploads.length, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('publish_state_error_on_missing_store_assets', async () => {
  const directory = makeTempDir();
  try {
    const store = createMockStore({
      directory,
      upstreamConfigs: {
        trusttunnel: { version: '1.3.0', buildTarballs: false },
        'trusttunnel-client': { buildTarballs: false },
      },
    });
    const versionsState = { trusttunnel: { version: '1.3.1', revision: 1 } };
    seedUnchangedPackage(store, versionsState, clientPkg, '1.3.1', 1);
    const { packages: results, errors } = await publishPackages({
      root,
      versionsState,
      assetsState: {},
      outputDir: join(directory, 'output'),
      workDir: join(directory, 'work'),
      fetchImpl: store.fetchImpl,
      verifySignature: () => {},
    });
    const endpointResult = results.find((item) => item.name === endpointPkg.name);
    assert.equal(endpointResult.status, 'failed');
    assert.ok(
      endpointResult.errors.some(
        (message) =>
          message.includes(endpointPkg.name) && message.includes('versions.json'),
      ),
      endpointResult.errors.join('\n'),
    );
    assert.equal(store.uploads.length, 0);
    assert.deepEqual(errors, []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('publish_unchanged_when_complete', async () => {
  const directory = makeTempDir();
  try {
    const store = createMockStore({
      directory,
      upstreamConfigs: {
        trusttunnel: { buildTarballs: false },
        'trusttunnel-client': { buildTarballs: false },
      },
    });
    const versionsState = {};
    seedUnchangedPackage(store, versionsState, endpointPkg, '1.3.1', 1);
    seedUnchangedPackage(store, versionsState, clientPkg, '1.3.1', 1);
    const assetsState = {};
    const { packages: results, errors } = await publishPackages({
      root,
      versionsState,
      assetsState,
      outputDir: join(directory, 'output'),
      workDir: join(directory, 'work'),
      fetchImpl: store.fetchImpl,
      verifySignature: () => {},
    });
    assert.equal(results.length, 2);
    for (const result of results) {
      assert.equal(result.status, 'unchanged');
      assert.deepEqual(result.errors, []);
    }
    assert.equal(store.uploads.length, 0);
    assert.deepEqual(errors, []);
    assert.deepEqual(assetsState, {});
    assert.deepEqual(versionsState, {
      trusttunnel: { version: '1.3.1', revision: 1 },
      'trusttunnel-client': { version: '1.3.1', revision: 1 },
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('publish_revision_bump_uploads_new_revision', { skip: !hasPackageSignTools }, async () => {
  const directory = makeTempDir();
  const originalRevision = endpointPkg.revision;
  let signingKey = null;
  try {
    signingKey = generateEphemeralSigningKey(directory);
    endpointPkg.revision = 2;
    const store = createMockStore({
      directory,
      upstreamConfigs: {
        'trusttunnel-client': { buildTarballs: false },
      },
    });
    const oldX86Name = rpmFileName(endpointPkg, '1.3.1', 1, 'x86_64');
    const oldArmName = rpmFileName(endpointPkg, '1.3.1', 1, 'aarch64');
    const oldX86Bytes = Buffer.from('old revision x86_64 asset');
    const oldArmBytes = Buffer.from('old revision aarch64 asset');
    store.addAsset(`${endpointPkg.name}-v1.3.1`, { name: oldX86Name, bytes: oldX86Bytes });
    store.addAsset(`${endpointPkg.name}-v1.3.1`, { name: oldArmName, bytes: oldArmBytes });
    const assetsState = {
      [oldX86Name]: sha256Hex(oldX86Bytes),
      [oldArmName]: sha256Hex(oldArmBytes),
    };
    const versionsState = { trusttunnel: { version: '1.3.1', revision: 1 } };
    seedUnchangedPackage(store, versionsState, clientPkg, '1.3.1', 1);
    const { packages: results } = await publishPackages({
      root,
      versionsState,
      assetsState,
      outputDir: join(directory, 'output'),
      workDir: join(directory, 'work'),
      fetchImpl: store.fetchImpl,
      verifySignature: () => {},
      signer: { keyId: signingKey.fingerprint, gnupgHome: signingKey.gnupgHome },
      publicKeyPath: signingKey.publicKeyPath,
    });
    const endpointResult = results.find((item) => item.name === endpointPkg.name);
    assert.equal(endpointResult.status, 'published');
    assert.deepEqual(endpointResult.errors, []);
    assert.equal(endpointResult.revision, 2);
    const newNames = ['x86_64', 'aarch64']
      .map((arch) => rpmFileName(endpointPkg, '1.3.1', 2, arch))
      .sort();
    assert.deepEqual(store.uploads.map((upload) => upload.name).sort(), newNames);
    const storedOldX86 = store.getAsset(`${endpointPkg.name}-v1.3.1`, oldX86Name);
    const storedOldArm = store.getAsset(`${endpointPkg.name}-v1.3.1`, oldArmName);
    assert.equal(storedOldX86.digest, `sha256:${sha256Hex(oldX86Bytes)}`);
    assert.equal(storedOldArm.digest, `sha256:${sha256Hex(oldArmBytes)}`);
    assert.deepEqual(storedOldX86.bytes, oldX86Bytes);
    assert.deepEqual(storedOldArm.bytes, oldArmBytes);
    assert.equal(assetsState[oldX86Name], sha256Hex(oldX86Bytes));
    assert.equal(assetsState[oldArmName], sha256Hex(oldArmBytes));
    for (const rpm of endpointResult.rpms) {
      assert.equal(assetsState[rpm.assetName], rpm.digest);
    }
    assert.deepEqual(versionsState[endpointPkg.name], { version: '1.3.1', revision: 2 });
  } finally {
    endpointPkg.revision = originalRevision;
    if (signingKey) {
      stopGnupg(signingKey.gnupgHome);
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('publish_existing_arch_and_missing_arch', { skip: !hasPackageSignTools }, async () => {
  const directory = makeTempDir();
  let signingKey = null;
  try {
    signingKey = generateEphemeralSigningKey(directory);
    const store = createMockStore({
      directory,
      upstreamConfigs: {
        'trusttunnel-client': { buildTarballs: false },
      },
    });
    const existingName = rpmFileName(endpointPkg, '1.3.1', 1, 'x86_64');
    const existingBytes = Buffer.from('existing x86_64 asset');
    store.addAsset(`${endpointPkg.name}-v1.3.1`, {
      name: existingName,
      bytes: existingBytes,
    });
    const existingHex = sha256Hex(existingBytes);
    const assetsState = { [existingName]: existingHex };
    const versionsState = {};
    seedUnchangedPackage(store, versionsState, clientPkg, '1.3.1', 1);
    const { packages: results } = await publishPackages({
      root,
      versionsState,
      assetsState,
      outputDir: join(directory, 'output'),
      workDir: join(directory, 'work'),
      fetchImpl: store.fetchImpl,
      verifySignature: () => {},
      signer: { keyId: signingKey.fingerprint, gnupgHome: signingKey.gnupgHome },
      publicKeyPath: signingKey.publicKeyPath,
    });
    const endpointResult = results.find((item) => item.name === endpointPkg.name);
    assert.equal(endpointResult.status, 'published');
    assert.deepEqual(endpointResult.errors, []);
    assert.equal(endpointResult.rpms.length, 1);
    const built = endpointResult.rpms[0];
    assert.equal(built.arch, 'aarch64');
    assert.equal(built.assetName, rpmFileName(endpointPkg, '1.3.1', 1, 'aarch64'));
    assert.equal(store.uploads.length, 1);
    assert.equal(store.uploads[0].name, built.assetName);
    const storedExisting = store.getAsset(`${endpointPkg.name}-v1.3.1`, existingName);
    assert.equal(storedExisting.digest, `sha256:${existingHex}`);
    assert.deepEqual(storedExisting.bytes, existingBytes);
    assert.deepEqual(assetsState, {
      [existingName]: existingHex,
      [built.assetName]: built.digest,
    });
    assert.deepEqual(versionsState[endpointPkg.name], { version: '1.3.1', revision: 1 });
  } finally {
    if (signingKey) {
      stopGnupg(signingKey.gnupgHome);
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('publish_missing_upstream_arch_warns', { skip: !hasPackageSignTools }, async () => {
  const directory = makeTempDir();
  let signingKey = null;
  try {
    signingKey = generateEphemeralSigningKey(directory);
    const store = createMockStore({
      directory,
      upstreamConfigs: {
        trusttunnel: { arches: ['x86_64'] },
        'trusttunnel-client': { buildTarballs: false },
      },
    });
    const versionsState = {};
    seedUnchangedPackage(store, versionsState, clientPkg, '1.3.1', 1);
    const assetsState = {};
    const warnings = [];
    const { packages: results } = await publishPackages({
      root,
      versionsState,
      assetsState,
      outputDir: join(directory, 'output'),
      workDir: join(directory, 'work'),
      fetchImpl: store.fetchImpl,
      verifySignature: () => {},
      warn: (message) => warnings.push(String(message)),
      signer: { keyId: signingKey.fingerprint, gnupgHome: signingKey.gnupgHome },
      publicKeyPath: signingKey.publicKeyPath,
    });
    const endpointResult = results.find((item) => item.name === endpointPkg.name);
    assert.equal(endpointResult.status, 'published');
    assert.deepEqual(endpointResult.errors, []);
    assert.equal(endpointResult.rpms.length, 1);
    const built = endpointResult.rpms[0];
    assert.equal(built.arch, 'x86_64');
    assert.ok(
      warnings.some(
        (message) =>
          message.includes(endpointPkg.name) && message.includes('aarch64'),
      ),
      warnings.join('\n'),
    );
    assert.equal(store.uploads.length, 1);
    assert.equal(store.uploads[0].name, built.assetName);
    assert.deepEqual(Object.keys(assetsState), [built.assetName]);
    assert.equal(assetsState[built.assetName], built.digest);
    assert.deepEqual(versionsState[endpointPkg.name], { version: '1.3.1', revision: 1 });
  } finally {
    if (signingKey) {
      stopGnupg(signingKey.gnupgHome);
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test(
  'publish_conflict_preflight_blocks_all_uploads',
  { skip: !hasPackageSignTools },
  async () => {
    const directory = makeTempDir();
    let signingKey = null;
    try {
      signingKey = generateEphemeralSigningKey(directory);
      const conflictName = rpmFileName(endpointPkg, '1.3.1', 1, 'x86_64');
      const conflictHex = 'f'.repeat(64);
      const desiredTag = `${endpointPkg.name}-v1.3.1`;
      let tagReads = 0;
      const store = createMockStore({
        directory,
        upstreamConfigs: {
          trusttunnel: {},
          'trusttunnel-client': { arches: [], buildTarballs: false },
        },
        onRequest: (request, storeApi) => {
          if (
            request.method === 'GET' &&
            request.url ===
              `https://api.github.com/repos/${repoSlug}/releases/tags/${encodeURIComponent(desiredTag)}`
          ) {
            tagReads += 1;
            if (tagReads === 2) {
              storeApi.addAsset(desiredTag, {
                name: conflictName,
                digest: `sha256:${conflictHex}`,
              });
            }
          }
        },
      });
      seedCompleteRelease(store, clientPkg, '1.3.1', 1);
      const versionsState = {
        trusttunnel: { version: '1.3.0', revision: 1 },
        'trusttunnel-client': { version: '1.3.0', revision: 1 },
      };
      const versionsSnapshot = JSON.parse(JSON.stringify(versionsState));
      const assetsState = {};
      const outputDir = join(directory, 'output');
      const { packages: results, errors } = await publishPackages({
        root,
        versionsState,
        assetsState,
        outputDir,
        workDir: join(directory, 'work'),
        fetchImpl: store.fetchImpl,
        verifySignature: () => {},
        signer: { keyId: signingKey.fingerprint, gnupgHome: signingKey.gnupgHome },
        publicKeyPath: signingKey.publicKeyPath,
      });
      const conflictPath = join(outputDir, conflictName);
      assert.ok(existsSync(conflictPath), 'built asset missing');
      const localDigest = sha256Hex(readFileSync(conflictPath));
      assert.equal(store.uploads.length, 0);
      assert.equal(errors.length, 1);
      for (const expected of [conflictName, conflictHex, localDigest]) {
        assert.ok(errors[0].includes(expected), errors[0]);
      }
      const endpointResult = results.find((item) => item.name === endpointPkg.name);
      const clientResult = results.find((item) => item.name === clientPkg.name);
      assert.equal(endpointResult.status, 'failed');
      assert.equal(clientResult.status, 'failed');
      for (const result of [endpointResult, clientResult]) {
        assert.ok(
          result.errors.some(
            (message) =>
              message.includes(conflictName) && message.includes(conflictHex),
          ),
          result.errors.join('\n'),
        );
      }
      assert.deepEqual(versionsState, versionsSnapshot);
      assert.deepEqual(assetsState, {});
    } finally {
      if (signingKey) {
        stopGnupg(signingKey.gnupgHome);
      }
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test(
  'publish_older_partial_assets_not_resumed',
  { skip: !hasPackageSignTools },
  async () => {
    const directory = makeTempDir();
    let signingKey = null;
    try {
      signingKey = generateEphemeralSigningKey(directory);
      const store = createMockStore({
        directory,
        upstreamConfigs: {
          'trusttunnel-client': { buildTarballs: false },
        },
      });
      const oldName = rpmFileName(endpointPkg, '1.3.0', 1, 'x86_64');
      const oldBytes = Buffer.from('old partial x86_64 asset');
      store.addAsset(`${endpointPkg.name}-v1.3.0`, {
        name: oldName,
        bytes: oldBytes,
      });
      const assetsState = { [oldName]: sha256Hex(oldBytes) };
      const versionsState = { trusttunnel: { version: '1.3.0', revision: 1 } };
      seedUnchangedPackage(store, versionsState, clientPkg, '1.3.1', 1);
      const { packages: results } = await publishPackages({
        root,
        versionsState,
        assetsState,
        outputDir: join(directory, 'output'),
        workDir: join(directory, 'work'),
        fetchImpl: store.fetchImpl,
        verifySignature: () => {},
        signer: { keyId: signingKey.fingerprint, gnupgHome: signingKey.gnupgHome },
        publicKeyPath: signingKey.publicKeyPath,
      });
      const endpointResult = results.find((item) => item.name === endpointPkg.name);
      assert.equal(endpointResult.status, 'published');
      assert.deepEqual(endpointResult.errors, []);
      assert.equal(endpointResult.rpms.length, 2);
      const newNames = ['x86_64', 'aarch64']
        .map((arch) => rpmFileName(endpointPkg, '1.3.1', 1, arch))
        .sort();
      assert.deepEqual(store.uploads.map((upload) => upload.name).sort(), newNames);
      assert.equal(
        store.uploads.some((upload) => upload.name.includes('1.3.0')),
        false,
      );
      const oldRelease = store.getRelease(`${endpointPkg.name}-v1.3.0`);
      assert.deepEqual(oldRelease.assets.map((asset) => asset.name), [oldName]);
      const storedOld = store.getAsset(`${endpointPkg.name}-v1.3.0`, oldName);
      assert.equal(storedOld.digest, `sha256:${sha256Hex(oldBytes)}`);
      assert.deepEqual(storedOld.bytes, oldBytes);
      assert.equal(assetsState[oldName], sha256Hex(oldBytes));
      for (const rpm of endpointResult.rpms) {
        assert.equal(assetsState[rpm.assetName], rpm.digest);
      }
      assert.equal(Object.keys(assetsState).length, 3);
      assert.deepEqual(versionsState[endpointPkg.name], { version: '1.3.1', revision: 1 });
    } finally {
      if (signingKey) {
        stopGnupg(signingKey.gnupgHome);
      }
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test(
  'publish_upload_verification_failure_records_error',
  { skip: !hasPackageSignTools },
  async () => {
    const directory = makeTempDir();
    let signingKey = null;
    try {
      signingKey = generateEphemeralSigningKey(directory);
      const failingName = rpmFileName(endpointPkg, '1.3.1', 1, 'x86_64');
      const store = createMockStore({
        directory,
        uploadDigest: (name) =>
          name === failingName ? `sha256:${'0'.repeat(64)}` : undefined,
      });
      const versionsState = {};
      const assetsState = {};
      const { packages: results, errors } = await publishPackages({
        root,
        versionsState,
        assetsState,
        outputDir: join(directory, 'output'),
        workDir: join(directory, 'work'),
        fetchImpl: store.fetchImpl,
        verifySignature: () => {},
        signer: { keyId: signingKey.fingerprint, gnupgHome: signingKey.gnupgHome },
        publicKeyPath: signingKey.publicKeyPath,
      });
      const endpointResult = results.find((item) => item.name === endpointPkg.name);
      const clientResult = results.find((item) => item.name === clientPkg.name);
      assert.equal(endpointResult.status, 'failed');
      assert.ok(
        endpointResult.errors.some((message) => message.includes(failingName)),
        endpointResult.errors.join('\n'),
      );
      assert.equal(clientResult.status, 'published');
      assert.deepEqual(clientResult.errors, []);
      assert.deepEqual(errors, []);
      assert.equal(assetsState[failingName], undefined);
      const armName = rpmFileName(endpointPkg, '1.3.1', 1, 'aarch64');
      const armRpm = endpointResult.rpms.find((rpm) => rpm.assetName === armName);
      assert.ok(armRpm, 'aarch64 rpm missing');
      assert.equal(assetsState[armName], armRpm.digest);
      for (const rpm of clientResult.rpms) {
        assert.equal(assetsState[rpm.assetName], rpm.digest);
      }
      assert.equal(Object.prototype.hasOwnProperty.call(versionsState, endpointPkg.name), false);
      assert.deepEqual(versionsState[clientPkg.name], { version: '1.3.1', revision: 1 });
      assert.equal(store.uploads.length, 4);
    } finally {
      if (signingKey) {
        stopGnupg(signingKey.gnupgHome);
      }
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test(
  'publish_partial_upload_keeps_verified_digest',
  { skip: !hasPackageSignTools },
  async () => {
    const directory = makeTempDir();
    let signingKey = null;
    try {
      signingKey = generateEphemeralSigningKey(directory);
      const failingName = rpmFileName(endpointPkg, '1.3.1', 1, 'aarch64');
      const store = createMockStore({
        directory,
        upstreamConfigs: {
          'trusttunnel-client': { buildTarballs: false },
        },
        uploadFailure: (name) => name === failingName,
      });
      const versionsState = {};
      seedUnchangedPackage(store, versionsState, clientPkg, '1.3.1', 1);
      const assetsState = {};
      const { packages: results } = await publishPackages({
        root,
        versionsState,
        assetsState,
        outputDir: join(directory, 'output'),
        workDir: join(directory, 'work'),
        fetchImpl: store.fetchImpl,
        verifySignature: () => {},
        signer: { keyId: signingKey.fingerprint, gnupgHome: signingKey.gnupgHome },
        publicKeyPath: signingKey.publicKeyPath,
      });
      const endpointResult = results.find((item) => item.name === endpointPkg.name);
      assert.equal(endpointResult.status, 'failed');
      assert.ok(
        endpointResult.errors.some((message) => message.includes(failingName)),
        endpointResult.errors.join('\n'),
      );
      const x86Name = rpmFileName(endpointPkg, '1.3.1', 1, 'x86_64');
      const x86Rpm = endpointResult.rpms.find((rpm) => rpm.assetName === x86Name);
      assert.ok(x86Rpm, 'x86_64 rpm missing');
      assert.equal(assetsState[x86Name], x86Rpm.digest);
      assert.equal(assetsState[failingName], undefined);
      assert.deepEqual(Object.keys(assetsState), [x86Name]);
      assert.equal(Object.prototype.hasOwnProperty.call(versionsState, endpointPkg.name), false);
      assert.deepEqual(versionsState[clientPkg.name], { version: '1.3.1', revision: 1 });
      assert.equal(store.uploads.length, 2);
    } finally {
      if (signingKey) {
        stopGnupg(signingKey.gnupgHome);
      }
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test('publish_assets_state_conflict_fails', { skip: !hasPackageSignTools }, async () => {
  const directory = makeTempDir();
  let signingKey = null;
  try {
    signingKey = generateEphemeralSigningKey(directory);
    const conflictName = rpmFileName(endpointPkg, '1.3.1', 1, 'x86_64');
    const existingHex = 'b'.repeat(64);
    const assetsState = { [conflictName]: existingHex };
    const store = createMockStore({ directory });
    const versionsState = {};
    const outputDir = join(directory, 'output');
    const { packages: results, errors } = await publishPackages({
      root,
      versionsState,
      assetsState,
      outputDir,
      workDir: join(directory, 'work'),
      fetchImpl: store.fetchImpl,
      verifySignature: () => {},
      signer: { keyId: signingKey.fingerprint, gnupgHome: signingKey.gnupgHome },
      publicKeyPath: signingKey.publicKeyPath,
    });
    const conflictPath = join(outputDir, conflictName);
    assert.ok(existsSync(conflictPath), 'built asset missing');
    const localDigest = sha256Hex(readFileSync(conflictPath));
    const endpointResult = results.find((item) => item.name === endpointPkg.name);
    const clientResult = results.find((item) => item.name === clientPkg.name);
    assert.equal(endpointResult.status, 'failed');
    assert.ok(
      endpointResult.errors.some(
        (message) =>
          message.includes(conflictName) &&
          message.includes(existingHex) &&
          message.includes(localDigest),
      ),
      endpointResult.errors.join('\n'),
    );
    assert.equal(clientResult.status, 'published');
    assert.deepEqual(clientResult.errors, []);
    assert.deepEqual(errors, []);
    const clientNames = clientResult.rpms.map((rpm) => rpm.assetName).sort();
    assert.deepEqual(store.uploads.map((upload) => upload.name).sort(), clientNames);
    assert.equal(assetsState[conflictName], existingHex);
    const endpointArmName = rpmFileName(endpointPkg, '1.3.1', 1, 'aarch64');
    assert.equal(assetsState[endpointArmName], undefined);
    for (const rpm of clientResult.rpms) {
      assert.equal(assetsState[rpm.assetName], rpm.digest);
    }
    assert.equal(Object.keys(assetsState).length, 3);
    assert.equal(Object.prototype.hasOwnProperty.call(versionsState, endpointPkg.name), false);
    assert.deepEqual(versionsState[clientPkg.name], { version: '1.3.1', revision: 1 });
  } finally {
    if (signingKey) {
      stopGnupg(signingKey.gnupgHome);
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('publish_package_isolation', { skip: !hasPackageSignTools }, async () => {
  const directory = makeTempDir();
  let signingKey = null;
  try {
    signingKey = generateEphemeralSigningKey(directory);
    const store = createMockStore({
      directory,
      upstreamConfigs: {
        'trusttunnel-client': { tag: '1.3.0', buildTarballs: false },
      },
    });
    const versionsState = {};
    const assetsState = {};
    const { packages: results, errors } = await publishPackages({
      root,
      versionsState,
      assetsState,
      outputDir: join(directory, 'output'),
      workDir: join(directory, 'work'),
      fetchImpl: store.fetchImpl,
      verifySignature: () => {},
      signer: { keyId: signingKey.fingerprint, gnupgHome: signingKey.gnupgHome },
      publicKeyPath: signingKey.publicKeyPath,
    });
    assert.equal(results.length, 2);
    const endpointResult = results.find((item) => item.name === endpointPkg.name);
    const clientResult = results.find((item) => item.name === clientPkg.name);
    assert.equal(endpointResult.status, 'published');
    assert.deepEqual(endpointResult.errors, []);
    assert.equal(endpointResult.rpms.length, 2);
    assert.equal(clientResult.status, 'failed');
    assert.ok(
      clientResult.errors.some((message) => message.includes('Invalid upstream tag')),
      clientResult.errors.join('\n'),
    );
    assert.equal(clientResult.rpms.length, 0);
    assert.deepEqual(errors, []);
    const endpointNames = endpointResult.rpms.map((rpm) => rpm.assetName).sort();
    assert.deepEqual(store.uploads.map((upload) => upload.name).sort(), endpointNames);
    for (const rpm of endpointResult.rpms) {
      assert.equal(assetsState[rpm.assetName], rpm.digest);
    }
    assert.deepEqual(versionsState[endpointPkg.name], { version: '1.3.1', revision: 1 });
    assert.equal(Object.prototype.hasOwnProperty.call(versionsState, clientPkg.name), false);
  } finally {
    if (signingKey) {
      stopGnupg(signingKey.gnupgHome);
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('collect_retained_top_three', async () => {
  const directory = makeTempDir();
  try {
    const store = createMockStore({ directory });
    const assetsState = {};
    const added = new Map();

    function addRetained(pkg, version, revision, arch) {
      const name = rpmFileName(pkg, version, revision, arch);
      const bytes = Buffer.from(`rpm bytes for ${name}`);
      const digest = sha256Hex(bytes);
      store.addAsset(`${pkg.name}-v${version}`, { name, bytes });
      assetsState[name] = digest;
      added.set(name, { bytes, digest });
      return name;
    }

    const included = [
      addRetained(endpointPkg, '1.3.0', 2, 'x86_64'),
      addRetained(endpointPkg, '1.3.0', 2, 'aarch64'),
      addRetained(endpointPkg, '1.3.0', 1, 'x86_64'),
      addRetained(endpointPkg, '1.3.0', 1, 'aarch64'),
      addRetained(endpointPkg, '1.2.0', 1, 'x86_64'),
      addRetained(endpointPkg, '1.2.0', 1, 'aarch64'),
      addRetained(endpointPkg, '1.1.0', 1, 'x86_64'),
      addRetained(clientPkg, '1.0.0', 1, 'x86_64'),
      addRetained(clientPkg, '1.0.0', 1, 'aarch64'),
    ];
    addRetained(endpointPkg, '1.0.0', 1, 'x86_64');
    addRetained(endpointPkg, '1.0.0', 1, 'aarch64');

    const nonMatchingTag = `${endpointPkg.name}-v2.0.0`;
    store.addRelease(nonMatchingTag);
    store.addAsset(nonMatchingTag, {
      name: `${endpointPkg.name}-2.0.0-1.riscv64.rpm`,
      bytes: Buffer.from('unsupported arch'),
    });
    store.addAsset(nonMatchingTag, {
      name: 'notes.txt',
      bytes: Buffer.from('not an rpm'),
    });
    store.addRelease(`${endpointPkg.name}-v1.4.0`);
    store.addAsset(`${clientPkg.name}-v1.0.0`, {
      name: `${clientPkg.name}-1.0.0-1.armv7hl.rpm`,
      bytes: Buffer.from('unsupported client arch'),
    });

    const beforeState = { ...assetsState };
    const outputDir = join(directory, 'retained');
    const result = await collectRetained({
      repoSlug,
      outputDir,
      assetsState,
      fetchImpl: store.fetchImpl,
      token: 'test-token',
    });

    const expectedNames = [...included].sort();
    assert.deepEqual(result.rpms.map((rpmPath) => basename(rpmPath)).sort(), expectedNames);
    for (const rpmPath of result.rpms) {
      const name = basename(rpmPath);
      assert.equal(dirname(rpmPath), outputDir);
      assert.deepEqual(readFileSync(rpmPath), added.get(name).bytes);
    }
    const expectedDigests = {};
    for (const name of expectedNames) {
      expectedDigests[name] = added.get(name).digest;
    }
    assert.deepEqual(result.expectedDigests, expectedDigests);

    const downloadedNames = store.requests
      .filter((request) => request.url.startsWith('https://example.test/store/'))
      .map((request) => decodeURIComponent(request.url.split('/').pop()))
      .sort();
    assert.deepEqual(downloadedNames, expectedNames);
    assert.deepEqual(assetsState, beforeState);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('collect_retained_adds_missing_digest', async () => {
  const directory = makeTempDir();
  try {
    const store = createMockStore({ directory });
    const endpointName = rpmFileName(endpointPkg, '1.3.1', 1, 'x86_64');
    const clientName = rpmFileName(clientPkg, '1.3.1', 1, 'x86_64');
    const endpointBytes = Buffer.from('endpoint retained bytes');
    const clientBytes = Buffer.from('client retained bytes');
    store.addAsset(`${endpointPkg.name}-v1.3.1`, {
      name: endpointName,
      bytes: endpointBytes,
    });
    store.addAsset(`${clientPkg.name}-v1.3.1`, {
      name: clientName,
      bytes: clientBytes,
    });
    const endpointDigest = sha256Hex(endpointBytes);
    const clientDigest = sha256Hex(clientBytes);
    const assetsState = { [clientName]: clientDigest };
    const outputDir = join(directory, 'retained');

    const result = await collectRetained({
      repoSlug,
      outputDir,
      assetsState,
      fetchImpl: store.fetchImpl,
      token: 'test-token',
    });

    assert.equal(assetsState[endpointName], endpointDigest);
    assert.equal(assetsState[clientName], clientDigest);
    assert.deepEqual(result.expectedDigests, {
      [endpointName]: endpointDigest,
      [clientName]: clientDigest,
    });
    assert.deepEqual(
      result.rpms.map((rpmPath) => basename(rpmPath)).sort(),
      [clientName, endpointName].sort(),
    );
    assert.deepEqual(readFileSync(join(outputDir, endpointName)), endpointBytes);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('collect_retained_fails_missing_api_digest', async () => {
  const directory = makeTempDir();
  try {
    const store = createMockStore({ directory });
    const endpointName = rpmFileName(endpointPkg, '1.3.1', 1, 'x86_64');
    const clientName = rpmFileName(clientPkg, '1.3.1', 1, 'x86_64');
    const clientBytes = Buffer.from('client retained bytes');
    store.addAsset(`${endpointPkg.name}-v1.3.1`, { name: endpointName });
    store.addAsset(`${clientPkg.name}-v1.3.1`, {
      name: clientName,
      bytes: clientBytes,
    });
    const assetsState = { [clientName]: sha256Hex(clientBytes) };

    await assert.rejects(
      collectRetained({
        repoSlug,
        outputDir: join(directory, 'retained'),
        assetsState,
        fetchImpl: store.fetchImpl,
        token: 'test-token',
      }),
      (error) => {
        const message = error?.message ?? String(error);
        assert.ok(message.includes(endpointName), message);
        assert.match(message, /digest/i);
        return true;
      },
    );
    assert.equal(assetsState[endpointName], undefined);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('collect_retained_fails_mismatch', async () => {
  const directory = makeTempDir();
  try {
    const store = createMockStore({ directory });
    const endpointName = rpmFileName(endpointPkg, '1.3.1', 1, 'x86_64');
    const clientName = rpmFileName(clientPkg, '1.3.1', 1, 'x86_64');
    const endpointBytes = Buffer.from('endpoint retained bytes');
    const clientBytes = Buffer.from('client retained bytes');
    store.addAsset(`${endpointPkg.name}-v1.3.1`, {
      name: endpointName,
      bytes: endpointBytes,
    });
    store.addAsset(`${clientPkg.name}-v1.3.1`, {
      name: clientName,
      bytes: clientBytes,
    });
    const actualDigest = sha256Hex(endpointBytes);
    const recordedDigest =
      actualDigest === 'f'.repeat(64) ? 'e'.repeat(64) : 'f'.repeat(64);
    const assetsState = {
      [endpointName]: recordedDigest,
      [clientName]: sha256Hex(clientBytes),
    };

    await assert.rejects(
      collectRetained({
        repoSlug,
        outputDir: join(directory, 'retained'),
        assetsState,
        fetchImpl: store.fetchImpl,
        token: 'test-token',
      }),
      (error) => {
        const message = error?.message ?? String(error);
        assert.ok(message.includes(endpointName), message);
        assert.ok(message.includes(recordedDigest), message);
        assert.ok(message.includes(actualDigest), message);
        return true;
      },
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('collect_retained_empty_package_fails', async () => {
  const directory = makeTempDir();
  try {
    const store = createMockStore({ directory });
    const endpointName = rpmFileName(endpointPkg, '1.3.1', 1, 'x86_64');
    const endpointBytes = Buffer.from('endpoint retained bytes');
    store.addAsset(`${endpointPkg.name}-v1.3.1`, {
      name: endpointName,
      bytes: endpointBytes,
    });
    store.addAsset(`${clientPkg.name}-v1.3.1`, {
      name: rpmFileName(clientPkg, '1.3.1', 1, 'x86_64').replace('.rpm', '.rpm.txt'),
      bytes: Buffer.from('not a matching asset'),
    });
    const assetsState = { [endpointName]: sha256Hex(endpointBytes) };

    await assert.rejects(
      collectRetained({
        repoSlug,
        outputDir: join(directory, 'retained'),
        assetsState,
        fetchImpl: store.fetchImpl,
        token: 'test-token',
      }),
      (error) => {
        const message = error?.message ?? String(error);
        assert.ok(message.includes(clientPkg.name), message);
        assert.ok(message.includes('zero retained assets'), message);
        return true;
      },
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('main_publish_no_work_no_force', { skip: !hasGpg }, async () => {
  const directory = makeTempDir();
  const recording = makeRecordingTempDir();
  let signingKey = null;
  let tempRoot = null;
  try {
    signingKey = generateEphemeralSigningKey(directory);
    const versions = {
      trusttunnel: { version: '1.3.1', revision: 1 },
      'trusttunnel-client': { version: '1.3.1', revision: 1 },
    };
    const assets = {};
    const store = createMockStore({
      directory,
      upstreamConfigs: {
        trusttunnel: { buildTarballs: false },
        'trusttunnel-client': { buildTarballs: false },
      },
    });
    seedCompleteRelease(store, endpointPkg, '1.3.1', 1);
    seedCompleteRelease(store, clientPkg, '1.3.1', 1);
    tempRoot = createTempRoot({ versions, assets });
    const versionsBefore = readFileSync(join(tempRoot, 'versions.json'), 'utf8');
    const assetsBefore = readFileSync(join(tempRoot, 'assets.json'), 'utf8');
    const siteDir = join(directory, 'site');
    const stdout = captureStream();
    const stderr = captureStream();
    const code = await main(
      ['--root', tempRoot, '--publish', '--sign', '--site', siteDir],
      {
        fetchImpl: store.fetchImpl,
        verifySignature: () => {},
        privateKey: signingKey.privateKey,
        makeTempDir: recording.makeTempDir,
        stdout,
        stderr,
      },
    );
    assert.equal(code, 0, stderr.text());
    assert.equal(store.uploads.length, 0);
    assert.equal(existsSync(siteDir), false);
    assert.equal(
      readFileSync(join(tempRoot, 'versions.json'), 'utf8'),
      versionsBefore,
    );
    assert.equal(
      readFileSync(join(tempRoot, 'assets.json'), 'utf8'),
      assetsBefore,
    );
    const resultPath = join(tempRoot, '.publish-result.json');
    assert.ok(existsSync(resultPath));
    const expectedResult = {
      published: false,
      packages: {
        trusttunnel: { status: 'unchanged', errors: [] },
        'trusttunnel-client': { status: 'unchanged', errors: [] },
      },
      errors: [],
    };
    const resultText = readFileSync(resultPath, 'utf8');
    assert.equal(resultText, stateFileText(expectedResult));
    assert.ok(resultText.endsWith('\n'));
    for (const created of recording.created) {
      assert.equal(existsSync(created), false, `temporary directory remains: ${created}`);
    }
  } finally {
    cleanupDirectories(recording.created);
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
    if (signingKey) {
      stopGnupg(signingKey.gnupgHome);
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('main_publish_result_override_and_no_site', { skip: !hasGpg }, async () => {
  const directory = makeTempDir();
  const recording = makeRecordingTempDir();
  let signingKey = null;
  let tempRoot = null;
  try {
    signingKey = generateEphemeralSigningKey(directory);
    const versions = {
      trusttunnel: { version: '1.3.1', revision: 1 },
      'trusttunnel-client': { version: '1.3.1', revision: 1 },
    };
    const assets = {};
    const store = createMockStore({
      directory,
      upstreamConfigs: {
        trusttunnel: { buildTarballs: false },
        'trusttunnel-client': { buildTarballs: false },
      },
    });
    seedCompleteRelease(store, endpointPkg, '1.3.1', 1);
    seedCompleteRelease(store, clientPkg, '1.3.1', 1);
    tempRoot = createTempRoot({ versions, assets });
    const versionsBefore = readFileSync(join(tempRoot, 'versions.json'), 'utf8');
    const assetsBefore = readFileSync(join(tempRoot, 'assets.json'), 'utf8');
    const resultPath = join(directory, 'custom-result.json');
    const siteDir = join(directory, 'site');
    const stdout = captureStream();
    const stderr = captureStream();
    const code = await main(
      ['--root', tempRoot, '--publish', '--sign', '--result', resultPath],
      {
        fetchImpl: store.fetchImpl,
        verifySignature: () => {},
        privateKey: signingKey.privateKey,
        makeTempDir: recording.makeTempDir,
        stdout,
        stderr,
      },
    );
    assert.equal(code, 0, stderr.text());
    assert.equal(store.uploads.length, 0);
    assert.equal(existsSync(siteDir), false);
    assert.equal(existsSync(join(tempRoot, '.publish-result.json')), false);
    assert.equal(
      readFileSync(join(tempRoot, 'versions.json'), 'utf8'),
      versionsBefore,
    );
    assert.equal(
      readFileSync(join(tempRoot, 'assets.json'), 'utf8'),
      assetsBefore,
    );
    assert.ok(existsSync(resultPath));
    const expectedResult = {
      published: false,
      packages: {
        trusttunnel: { status: 'unchanged', errors: [] },
        'trusttunnel-client': { status: 'unchanged', errors: [] },
      },
      errors: [],
    };
    assert.equal(readFileSync(resultPath, 'utf8'), stateFileText(expectedResult));
  } finally {
    cleanupDirectories(recording.created);
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
    if (signingKey) {
      stopGnupg(signingKey.gnupgHome);
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test(
  'main_publish_new_version_site_and_state',
  { skip: !hasSignedSiteTools },
  async () => {
    const directory = makeTempDir();
    const recording = makeRecordingTempDir();
    let signingKey = null;
    let tempRoot = null;
    try {
      signingKey = generateEphemeralSigningKey(directory);
      const versions = {
        trusttunnel: { version: '1.3.1', revision: 1 },
        'trusttunnel-client': { version: '1.3.0', revision: 1 },
      };
      const assetsState = {};
      const store = createMockStore({
        directory,
        upstreamConfigs: {
          trusttunnel: { version: '1.3.1', buildTarballs: false },
          'trusttunnel-client': { version: '1.3.2' },
        },
      });
      seedSignedRetainedRelease(
        store,
        assetsState,
        directory,
        signingKey,
        endpointPkg,
        '1.3.1',
        1,
      );
      seedSignedRetainedRelease(
        store,
        assetsState,
        directory,
        signingKey,
        clientPkg,
        '1.3.0',
        1,
      );
      tempRoot = createTempRoot({ versions, assets: assetsState });
      const siteDir = join(directory, 'site');
      const stdout = captureStream();
      const stderr = captureStream();
      const code = await main(
        ['--root', tempRoot, '--publish', '--sign', '--site', siteDir],
        {
          fetchImpl: store.fetchImpl,
          verifySignature: () => {},
          privateKey: signingKey.privateKey,
          makeTempDir: recording.makeTempDir,
          stdout,
          stderr,
        },
      );
      assert.equal(code, 0, stderr.text());
      const newClientNames = ['x86_64', 'aarch64']
        .map((arch) => rpmFileName(clientPkg, '1.3.2', 1, arch))
        .sort();
      assert.deepEqual(store.uploads.map((upload) => upload.name).sort(), newClientNames);
      const expectedVersions = {
        trusttunnel: { version: '1.3.1', revision: 1 },
        'trusttunnel-client': { version: '1.3.2', revision: 1 },
      };
      const expectedAssets = allStoreAssetsState(store);
      assert.equal(
        readFileSync(join(tempRoot, 'versions.json'), 'utf8'),
        versionsFileText(expectedVersions),
      );
      assert.equal(
        readFileSync(join(tempRoot, 'assets.json'), 'utf8'),
        assetsFileText(expectedAssets),
      );
      const expectedRpms = Object.keys(expectedAssets).sort();
      assert.deepEqual(
        readdirSync(siteDir)
          .filter((name) => name.endsWith('.rpm'))
          .sort(),
        expectedRpms,
      );
      for (const relative of [
        join('repodata', 'repomd.xml.asc'),
        join('keys', 'trusttunnel.asc'),
        'trusttunnel.repo',
        'index.html',
      ]) {
        assert.ok(existsSync(join(siteDir, relative)), `missing ${relative}`);
      }
      assert.doesNotThrow(() => verifySite(siteDir, join(siteDir, keyPath)));
      const expectedResult = {
        published: true,
        packages: {
          trusttunnel: { status: 'unchanged', errors: [] },
          'trusttunnel-client': { status: 'published', errors: [] },
        },
        errors: [],
      };
      assert.equal(
        readFileSync(join(tempRoot, '.publish-result.json'), 'utf8'),
        stateFileText(expectedResult),
      );
    } finally {
      cleanupDirectories(recording.created);
      if (tempRoot) {
        rmSync(tempRoot, { recursive: true, force: true });
      }
      if (signingKey) {
        stopGnupg(signingKey.gnupgHome);
      }
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test(
  'main_publish_force_rebuilds_site',
  { skip: !hasSignedSiteToolsWithoutTar },
  async () => {
    const directory = makeTempDir();
    const recording = makeRecordingTempDir();
    let signingKey = null;
    let tempRoot = null;
    try {
      signingKey = generateEphemeralSigningKey(directory);
      const versions = {
        trusttunnel: { version: '1.3.1', revision: 1 },
        'trusttunnel-client': { version: '1.3.1', revision: 1 },
      };
      const assetsState = {};
      const store = createMockStore({
        directory,
        upstreamConfigs: {
          trusttunnel: { version: '1.3.1', buildTarballs: false },
          'trusttunnel-client': { version: '1.3.1', buildTarballs: false },
        },
      });
      seedSignedRetainedRelease(
        store,
        assetsState,
        directory,
        signingKey,
        endpointPkg,
        '1.3.1',
        1,
      );
      seedSignedRetainedRelease(
        store,
        assetsState,
        directory,
        signingKey,
        clientPkg,
        '1.3.1',
        1,
      );
      tempRoot = createTempRoot({ versions, assets: assetsState });
      const versionsBefore = readFileSync(join(tempRoot, 'versions.json'), 'utf8');
      const assetsBefore = readFileSync(join(tempRoot, 'assets.json'), 'utf8');
      const siteDir = join(directory, 'site');
      const stdout = captureStream();
      const stderr = captureStream();
      const code = await main(
        [
          '--root',
          tempRoot,
          '--publish',
          '--sign',
          '--site',
          siteDir,
          '--force',
        ],
        {
          fetchImpl: store.fetchImpl,
          verifySignature: () => {},
          privateKey: signingKey.privateKey,
          makeTempDir: recording.makeTempDir,
          stdout,
          stderr,
        },
      );
      assert.equal(code, 0, stderr.text());
      assert.equal(store.uploads.length, 0);
      assert.deepEqual(
        readdirSync(siteDir)
          .filter((name) => name.endsWith('.rpm'))
          .sort(),
        Object.keys(assetsState).sort(),
      );
      assert.doesNotThrow(() => verifySite(siteDir, join(siteDir, keyPath)));
      assert.equal(
        readFileSync(join(tempRoot, 'versions.json'), 'utf8'),
        versionsBefore,
      );
      assert.equal(
        readFileSync(join(tempRoot, 'assets.json'), 'utf8'),
        assetsBefore,
      );
      const expectedResult = {
        published: true,
        packages: {
          trusttunnel: { status: 'unchanged', errors: [] },
          'trusttunnel-client': { status: 'unchanged', errors: [] },
        },
        errors: [],
      };
      assert.equal(
        readFileSync(join(tempRoot, '.publish-result.json'), 'utf8'),
        stateFileText(expectedResult),
      );
      for (const created of recording.created) {
        assert.equal(existsSync(created), false, `temporary directory remains: ${created}`);
      }
    } finally {
      cleanupDirectories(recording.created);
      if (tempRoot) {
        rmSync(tempRoot, { recursive: true, force: true });
      }
      if (signingKey) {
        stopGnupg(signingKey.gnupgHome);
      }
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test('main_publish_force_empty_store_fails', { skip: !hasGpg }, async () => {
  const directory = makeTempDir();
  const recording = makeRecordingTempDir();
  let signingKey = null;
  let tempRoot = null;
  try {
    signingKey = generateEphemeralSigningKey(directory);
    const versions = {
      trusttunnel: { version: '1.3.1', revision: 1 },
    };
    const assets = {};
    const store = createMockStore({
      directory,
      upstreamConfigs: {
        trusttunnel: { version: '1.3.1', buildTarballs: false },
        'trusttunnel-client': {
          version: '1.3.1',
          arches: [],
          buildTarballs: false,
        },
      },
    });
    seedCompleteRelease(store, endpointPkg, '1.3.1', 1);
    tempRoot = createTempRoot({ versions, assets });
    const versionsBefore = readFileSync(join(tempRoot, 'versions.json'), 'utf8');
    const assetsBefore = readFileSync(join(tempRoot, 'assets.json'), 'utf8');
    const siteDir = join(directory, 'site');
    mkdirSync(siteDir, { recursive: true });
    const marker = join(siteDir, 'marker.txt');
    writeFileSync(marker, 'stale site\n');
    const stdout = captureStream();
    const stderr = captureStream();
    const code = await main(
      [
        '--root',
        tempRoot,
        '--publish',
        '--sign',
        '--site',
        siteDir,
        '--force',
      ],
      {
        fetchImpl: store.fetchImpl,
        verifySignature: () => {},
        privateKey: signingKey.privateKey,
        makeTempDir: recording.makeTempDir,
        stdout,
        stderr,
      },
    );
    assert.equal(code, 1);
    assert.equal(store.uploads.length, 0);
    assert.equal(existsSync(marker), false);
    assert.equal(existsSync(siteDir), false);
    assert.equal(
      readFileSync(join(tempRoot, 'versions.json'), 'utf8'),
      versionsBefore,
    );
    assert.equal(
      readFileSync(join(tempRoot, 'assets.json'), 'utf8'),
      assetsBefore,
    );
    const result = JSON.parse(
      readFileSync(join(tempRoot, '.publish-result.json'), 'utf8'),
    );
    assert.equal(result.published, false);
    assert.ok(
      result.errors.some(
        (message) =>
          message.includes(clientPkg.name) && message.includes('retained assets'),
      ),
      result.errors.join('\n'),
    );
    assert.equal(result.packages[clientPkg.name].status, 'failed');
    assert.equal(result.packages[endpointPkg.name].status, 'unchanged');
  } finally {
    cleanupDirectories(recording.created);
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
    if (signingKey) {
      stopGnupg(signingKey.gnupgHome);
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test(
  'main_publish_package_error_publishes_healthy',
  { skip: !hasSignedSiteTools },
  async () => {
    const directory = makeTempDir();
    const recording = makeRecordingTempDir();
    let signingKey = null;
    let tempRoot = null;
    try {
      signingKey = generateEphemeralSigningKey(directory);
      const versions = {
        trusttunnel: { version: '1.3.0', revision: 1 },
        'trusttunnel-client': { version: '1.3.0', revision: 1 },
      };
      const assetsState = {};
      const store = createMockStore({
        directory,
        upstreamConfigs: {
          trusttunnel: { version: '1.3.1' },
          'trusttunnel-client': { tag: 'invalid', buildTarballs: false },
        },
      });
      seedSignedRetainedRelease(
        store,
        assetsState,
        directory,
        signingKey,
        clientPkg,
        '1.3.0',
        1,
        ['x86_64'],
      );
      tempRoot = createTempRoot({ versions, assets: assetsState });
      const siteDir = join(directory, 'site');
      const stdout = captureStream();
      const stderr = captureStream();
      const code = await main(
        ['--root', tempRoot, '--publish', '--sign', '--site', siteDir],
        {
          fetchImpl: store.fetchImpl,
          verifySignature: () => {},
          privateKey: signingKey.privateKey,
          makeTempDir: recording.makeTempDir,
          stdout,
          stderr,
        },
      );
      assert.equal(code, 1);
      const expectedVersions = {
        trusttunnel: { version: '1.3.1', revision: 1 },
        'trusttunnel-client': { version: '1.3.0', revision: 1 },
      };
      const expectedAssets = allStoreAssetsState(store);
      assert.equal(
        readFileSync(join(tempRoot, 'versions.json'), 'utf8'),
        versionsFileText(expectedVersions),
      );
      assert.equal(
        readFileSync(join(tempRoot, 'assets.json'), 'utf8'),
        assetsFileText(expectedAssets),
      );
      const expectedRpms = Object.keys(expectedAssets).sort();
      assert.deepEqual(
        readdirSync(siteDir)
          .filter((name) => name.endsWith('.rpm'))
          .sort(),
        expectedRpms,
      );
      assert.doesNotThrow(() => verifySite(siteDir, join(siteDir, keyPath)));
      const result = JSON.parse(
        readFileSync(join(tempRoot, '.publish-result.json'), 'utf8'),
      );
      assert.equal(result.published, true);
      assert.equal(result.packages[endpointPkg.name].status, 'published');
      assert.equal(result.packages[clientPkg.name].status, 'failed');
      assert.ok(
        result.packages[clientPkg.name].errors.some((message) =>
          message.includes('Invalid upstream tag'),
        ),
        result.packages[clientPkg.name].errors.join('\n'),
      );
      assert.deepEqual(result.errors, []);
    } finally {
      cleanupDirectories(recording.created);
      if (tempRoot) {
        rmSync(tempRoot, { recursive: true, force: true });
      }
      if (signingKey) {
        stopGnupg(signingKey.gnupgHome);
      }
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test(
  'main_publish_site_verification_failure_keeps_no_state',
  { skip: !hasSignedSiteTools },
  async () => {
    const directory = makeTempDir();
    const recording = makeRecordingTempDir();
    let signingKey = null;
    let tempRoot = null;
    try {
      signingKey = generateEphemeralSigningKey(directory);
      const versions = {
        trusttunnel: { version: '1.3.0', revision: 1 },
        'trusttunnel-client': { version: '1.3.1', revision: 1 },
      };
      const assetsState = {};
      const store = createMockStore({
        directory,
        upstreamConfigs: {
          trusttunnel: { version: '1.3.1' },
          'trusttunnel-client': { version: '1.3.1', buildTarballs: false },
        },
      });
      seedSignedRetainedRelease(
        store,
        assetsState,
        directory,
        signingKey,
        clientPkg,
        '1.3.1',
        1,
      );
      tempRoot = createTempRoot({ versions, assets: assetsState });
      const versionsBefore = readFileSync(join(tempRoot, 'versions.json'), 'utf8');
      const assetsBefore = readFileSync(join(tempRoot, 'assets.json'), 'utf8');
      const siteDir = join(directory, 'site');
      mkdirSync(siteDir, { recursive: true });
      const marker = join(siteDir, 'marker.txt');
      writeFileSync(marker, 'stale site\n');
      const stdout = captureStream();
      const stderr = captureStream();
      const code = await main(
        ['--root', tempRoot, '--publish', '--sign', '--site', siteDir],
        {
          fetchImpl: store.fetchImpl,
          verifySignature: () => {},
          privateKey: signingKey.privateKey,
          verifySiteImpl: () => {
            throw new Error('injected site verification failure');
          },
          makeTempDir: recording.makeTempDir,
          stdout,
          stderr,
        },
      );
      assert.equal(code, 1);
      assert.equal(existsSync(marker), false);
      assert.equal(existsSync(siteDir), false);
      assert.equal(
        readdirSync(directory).some((name) => name.startsWith('.site-verify-')),
        false,
      );
      assert.equal(
        readFileSync(join(tempRoot, 'versions.json'), 'utf8'),
        versionsBefore,
      );
      assert.equal(
        readFileSync(join(tempRoot, 'assets.json'), 'utf8'),
        assetsBefore,
      );
      const result = JSON.parse(
        readFileSync(join(tempRoot, '.publish-result.json'), 'utf8'),
      );
      assert.equal(result.published, false);
      assert.ok(
        result.errors.some((message) =>
          message.includes('injected site verification failure'),
        ),
        result.errors.join('\n'),
      );
      for (const created of recording.created) {
        assert.equal(existsSync(created), false, `temporary directory remains: ${created}`);
      }
    } finally {
      cleanupDirectories(recording.created);
      if (tempRoot) {
        rmSync(tempRoot, { recursive: true, force: true });
      }
      if (signingKey) {
        stopGnupg(signingKey.gnupgHome);
      }
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test(
  'main_publish_conflict_preflight_fails_no_site',
  { skip: !hasPackageSignTools },
  async () => {
    const directory = makeTempDir();
    const recording = makeRecordingTempDir();
    let signingKey = null;
    let tempRoot = null;
    try {
      signingKey = generateEphemeralSigningKey(directory);
      const versions = {
        trusttunnel: { version: '1.3.0', revision: 1 },
        'trusttunnel-client': { version: '1.3.1', revision: 1 },
      };
      const assets = {};
      const conflictName = rpmFileName(endpointPkg, '1.3.1', 1, 'x86_64');
      const conflictHex = 'f'.repeat(64);
      const desiredTag = `${endpointPkg.name}-v1.3.1`;
      let tagReads = 0;
      const store = createMockStore({
        directory,
        upstreamConfigs: {
          trusttunnel: { version: '1.3.1' },
          'trusttunnel-client': { version: '1.3.1', buildTarballs: false },
        },
        onRequest: (request, storeApi) => {
          if (
            request.method === 'GET' &&
            request.url ===
              `https://api.github.com/repos/${repoSlug}/releases/tags/${encodeURIComponent(desiredTag)}`
          ) {
            tagReads += 1;
            if (tagReads === 2) {
              storeApi.addAsset(desiredTag, {
                name: conflictName,
                digest: `sha256:${conflictHex}`,
              });
            }
          }
        },
      });
      seedCompleteRelease(store, clientPkg, '1.3.1', 1);
      tempRoot = createTempRoot({ versions, assets });
      const versionsBefore = readFileSync(join(tempRoot, 'versions.json'), 'utf8');
      const assetsBefore = readFileSync(join(tempRoot, 'assets.json'), 'utf8');
      const siteDir = join(directory, 'site');
      const stdout = captureStream();
      const stderr = captureStream();
      const code = await main(
        ['--root', tempRoot, '--publish', '--sign', '--site', siteDir],
        {
          fetchImpl: store.fetchImpl,
          verifySignature: () => {},
          privateKey: signingKey.privateKey,
          makeTempDir: recording.makeTempDir,
          stdout,
          stderr,
        },
      );
      assert.equal(code, 1);
      assert.equal(store.uploads.length, 0);
      assert.equal(existsSync(siteDir), false);
      assert.equal(
        readFileSync(join(tempRoot, 'versions.json'), 'utf8'),
        versionsBefore,
      );
      assert.equal(
        readFileSync(join(tempRoot, 'assets.json'), 'utf8'),
        assetsBefore,
      );
      const result = JSON.parse(
        readFileSync(join(tempRoot, '.publish-result.json'), 'utf8'),
      );
      assert.equal(result.published, false);
      assert.equal(result.errors.length, 1);
      const message = result.errors[0];
      assert.ok(message.includes(conflictName), message);
      assert.ok(message.includes(conflictHex), message);
      const digestTokens = message.match(/[0-9a-f]{64}/g) ?? [];
      assert.ok(digestTokens.includes(conflictHex), message);
      assert.ok(
        digestTokens.some((digest) => digest !== conflictHex),
        message,
      );
      assert.equal(result.packages[endpointPkg.name].status, 'failed');
      assert.equal(result.packages[clientPkg.name].status, 'unchanged');
    } finally {
      cleanupDirectories(recording.created);
      if (tempRoot) {
        rmSync(tempRoot, { recursive: true, force: true });
      }
      if (signingKey) {
        stopGnupg(signingKey.gnupgHome);
      }
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test('main_publish_stale_site_removed_at_start', { skip: !hasGpg }, async () => {
  const directory = makeTempDir();
  const recording = makeRecordingTempDir();
  let signingKey = null;
  let tempRoot = null;
  try {
    signingKey = generateEphemeralSigningKey(directory);
    const versions = {};
    const assets = {};
    const store = createMockStore({
      directory,
      upstreamConfigs: {
        trusttunnel: { tag: '1.3.0', buildTarballs: false },
        'trusttunnel-client': { tag: '1.3.0', buildTarballs: false },
      },
    });
    tempRoot = createTempRoot({ versions, assets });
    const versionsBefore = readFileSync(join(tempRoot, 'versions.json'), 'utf8');
    const assetsBefore = readFileSync(join(tempRoot, 'assets.json'), 'utf8');
    const siteDir = join(directory, 'site');
    mkdirSync(siteDir, { recursive: true });
    const marker = join(siteDir, 'marker.txt');
    writeFileSync(marker, 'stale site\n');
    const stdout = captureStream();
    const stderr = captureStream();
    const code = await main(
      ['--root', tempRoot, '--publish', '--sign', '--site', siteDir],
      {
        fetchImpl: store.fetchImpl,
        verifySignature: () => {},
        privateKey: signingKey.privateKey,
        makeTempDir: recording.makeTempDir,
        stdout,
        stderr,
      },
    );
    assert.equal(code, 1);
    assert.equal(existsSync(marker), false);
    assert.equal(existsSync(siteDir), false);
    assert.equal(
      readFileSync(join(tempRoot, 'versions.json'), 'utf8'),
      versionsBefore,
    );
    assert.equal(
      readFileSync(join(tempRoot, 'assets.json'), 'utf8'),
      assetsBefore,
    );
    const result = JSON.parse(
      readFileSync(join(tempRoot, '.publish-result.json'), 'utf8'),
    );
    assert.equal(result.published, false);
    assert.deepEqual(result.errors, []);
    for (const pkg of [endpointPkg, clientPkg]) {
      assert.equal(result.packages[pkg.name].status, 'failed');
      assert.ok(
        result.packages[pkg.name].errors.some((message) =>
          message.includes('Invalid upstream tag'),
        ),
        result.packages[pkg.name].errors.join('\n'),
      );
    }
  } finally {
    cleanupDirectories(recording.created);
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
    if (signingKey) {
      stopGnupg(signingKey.gnupgHome);
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('main_publish_state_read_error_writes_result', { skip: !hasGpg }, async () => {
  const directory = makeTempDir();
  const recording = makeRecordingTempDir();
  let signingKey = null;
  let tempRoot = null;
  try {
    signingKey = generateEphemeralSigningKey(directory);
    tempRoot = createTempRoot();
    writeFileSync(join(tempRoot, 'versions.json'), '{not json');
    const malformed = readFileSync(join(tempRoot, 'versions.json'), 'utf8');
    const store = createMockStore({
      directory,
      upstreamConfigs: {
        trusttunnel: { buildTarballs: false },
        'trusttunnel-client': { buildTarballs: false },
      },
    });
    const siteDir = join(directory, 'site');
    const stdout = captureStream();
    const stderr = captureStream();
    const code = await main(
      ['--root', tempRoot, '--publish', '--sign', '--site', siteDir],
      {
        fetchImpl: store.fetchImpl,
        verifySignature: () => {},
        privateKey: signingKey.privateKey,
        makeTempDir: recording.makeTempDir,
        stdout,
        stderr,
      },
    );
    assert.equal(code, 1);
    assert.ok(stderr.text().includes('versions.json'), stderr.text());
    assert.equal(store.uploads.length, 0);
    assert.equal(existsSync(siteDir), false);
    assert.equal(readFileSync(join(tempRoot, 'versions.json'), 'utf8'), malformed);
    assert.equal(existsSync(join(tempRoot, 'assets.json')), false);
    const result = JSON.parse(
      readFileSync(join(tempRoot, '.publish-result.json'), 'utf8'),
    );
    assert.equal(result.published, false);
    assert.deepEqual(result.packages, {});
    assert.ok(
      result.errors.some((message) => message.includes('versions.json')),
      result.errors.join('\n'),
    );
  } finally {
    cleanupDirectories(recording.created);
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
    if (signingKey) {
      stopGnupg(signingKey.gnupgHome);
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test(
  'main_publish_no_site_with_work_returns_error',
  { skip: !hasPackageSignTools },
  async () => {
    const directory = makeTempDir();
    const recording = makeRecordingTempDir();
    let signingKey = null;
    let tempRoot = null;
    try {
      signingKey = generateEphemeralSigningKey(directory);
      const versions = {
        trusttunnel: { version: '1.3.0', revision: 1 },
        'trusttunnel-client': { version: '1.3.1', revision: 1 },
      };
      const assets = {};
      const store = createMockStore({
        directory,
        upstreamConfigs: {
          trusttunnel: { version: '1.3.1' },
          'trusttunnel-client': { version: '1.3.1', buildTarballs: false },
        },
      });
      seedCompleteRelease(store, clientPkg, '1.3.1', 1);
      tempRoot = createTempRoot({ versions, assets });
      const versionsBefore = readFileSync(join(tempRoot, 'versions.json'), 'utf8');
      const assetsBefore = readFileSync(join(tempRoot, 'assets.json'), 'utf8');
      let assembleCalled = false;
      const stdout = captureStream();
      const stderr = captureStream();
      const code = await main(
        ['--root', tempRoot, '--publish', '--sign'],
        {
          fetchImpl: store.fetchImpl,
          verifySignature: () => {},
          privateKey: signingKey.privateKey,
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
      assert.equal(assembleCalled, false);
      assert.equal(
        readFileSync(join(tempRoot, 'versions.json'), 'utf8'),
        versionsBefore,
      );
      assert.equal(
        readFileSync(join(tempRoot, 'assets.json'), 'utf8'),
        assetsBefore,
      );
      const result = JSON.parse(
        readFileSync(join(tempRoot, '.publish-result.json'), 'utf8'),
      );
      assert.equal(result.published, false);
      assert.ok(
        result.errors.includes('--site is required when a package is published'),
        result.errors.join('\n'),
      );
      assert.equal(result.packages[endpointPkg.name].status, 'published');
      assert.equal(result.packages[clientPkg.name].status, 'unchanged');
      for (const created of recording.created) {
        assert.equal(existsSync(created), false, `temporary directory remains: ${created}`);
      }
    } finally {
      cleanupDirectories(recording.created);
      if (tempRoot) {
        rmSync(tempRoot, { recursive: true, force: true });
      }
      if (signingKey) {
        stopGnupg(signingKey.gnupgHome);
      }
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test(
  'main_publish_state_write_failure_records_error',
  { skip: !hasSignedSiteToolsWithoutTar },
  async () => {
    const directory = makeTempDir();
    const recording = makeRecordingTempDir();
    let signingKey = null;
    let tempRoot = null;
    try {
      signingKey = generateEphemeralSigningKey(directory);
      const versions = {
        trusttunnel: { version: '1.3.0', revision: 1 },
        'trusttunnel-client': { version: '1.3.0', revision: 1 },
      };
      const assetsState = {};
      const store = createMockStore({
        directory,
        upstreamConfigs: {
          trusttunnel: { version: '1.3.1', buildTarballs: false },
          'trusttunnel-client': { version: '1.3.1', buildTarballs: false },
        },
      });
      seedSignedRetainedRelease(
        store,
        assetsState,
        directory,
        signingKey,
        endpointPkg,
        '1.3.1',
        1,
      );
      seedSignedRetainedRelease(
        store,
        assetsState,
        directory,
        signingKey,
        clientPkg,
        '1.3.1',
        1,
      );
      tempRoot = createTempRoot({ versions, assets: assetsState });
      const versionsBefore = readFileSync(join(tempRoot, 'versions.json'), 'utf8');
      const assetsBefore = readFileSync(join(tempRoot, 'assets.json'), 'utf8');
      const siteDir = join(directory, 'site');
      const stdout = captureStream();
      const stderr = captureStream();
      const code = await main(
        ['--root', tempRoot, '--publish', '--sign', '--site', siteDir],
        {
          fetchImpl: store.fetchImpl,
          verifySignature: () => {},
          privateKey: signingKey.privateKey,
          writeStateImpl: () => {
            throw new Error('injected state write failure');
          },
          makeTempDir: recording.makeTempDir,
          stdout,
          stderr,
        },
      );
      assert.equal(code, 1);
      assert.ok(stderr.text().includes('injected state write failure'), stderr.text());
      assert.equal(store.uploads.length, 0);
      assert.equal(
        readFileSync(join(tempRoot, 'versions.json'), 'utf8'),
        versionsBefore,
      );
      assert.equal(
        readFileSync(join(tempRoot, 'assets.json'), 'utf8'),
        assetsBefore,
      );
      assert.doesNotThrow(() => verifySite(siteDir, join(siteDir, keyPath)));
      const result = JSON.parse(
        readFileSync(join(tempRoot, '.publish-result.json'), 'utf8'),
      );
      assert.equal(result.published, true);
      assert.ok(
        result.errors.some((message) =>
          message.includes('injected state write failure'),
        ),
        result.errors.join('\n'),
      );
      assert.equal(result.packages[endpointPkg.name].status, 'published');
      assert.equal(result.packages[clientPkg.name].status, 'published');
    } finally {
      cleanupDirectories(recording.created);
      if (tempRoot) {
        rmSync(tempRoot, { recursive: true, force: true });
      }
      if (signingKey) {
        stopGnupg(signingKey.gnupgHome);
      }
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test(
  'main_publish_state_update_rebuilds_site',
  { skip: !hasSignedSiteToolsWithoutTar },
  async () => {
    const directory = makeTempDir();
    const recording = makeRecordingTempDir();
    let signingKey = null;
    let tempRoot = null;
    try {
      signingKey = generateEphemeralSigningKey(directory);
      const versions = {
        trusttunnel: { version: '1.3.0', revision: 1 },
        'trusttunnel-client': { version: '1.3.0', revision: 1 },
      };
      const assetsState = {};
      const store = createMockStore({
        directory,
        upstreamConfigs: {
          trusttunnel: { version: '1.3.1', arches: [], buildTarballs: false },
          'trusttunnel-client': {
            version: '1.3.1',
            arches: [],
            buildTarballs: false,
          },
        },
      });
      seedSignedRetainedRelease(
        store,
        assetsState,
        directory,
        signingKey,
        endpointPkg,
        '1.3.1',
        1,
      );
      seedSignedRetainedRelease(
        store,
        assetsState,
        directory,
        signingKey,
        clientPkg,
        '1.3.1',
        1,
      );
      tempRoot = createTempRoot({ versions, assets: assetsState });
      const siteDir = join(directory, 'site');
      const stdout = captureStream();
      const stderr = captureStream();
      const code = await main(
        ['--root', tempRoot, '--publish', '--sign', '--site', siteDir],
        {
          fetchImpl: store.fetchImpl,
          verifySignature: () => {},
          privateKey: signingKey.privateKey,
          makeTempDir: recording.makeTempDir,
          stdout,
          stderr,
        },
      );
      assert.equal(code, 0, stderr.text());
      assert.equal(store.uploads.length, 0);
      assert.deepEqual(
        readdirSync(siteDir)
          .filter((name) => name.endsWith('.rpm'))
          .sort(),
        Object.keys(assetsState).sort(),
      );
      assert.doesNotThrow(() => verifySite(siteDir, join(siteDir, keyPath)));
      const expectedVersions = {
        trusttunnel: { version: '1.3.1', revision: 1 },
        'trusttunnel-client': { version: '1.3.1', revision: 1 },
      };
      assert.equal(
        readFileSync(join(tempRoot, 'versions.json'), 'utf8'),
        versionsFileText(expectedVersions),
      );
      assert.equal(
        readFileSync(join(tempRoot, 'assets.json'), 'utf8'),
        assetsFileText(assetsState),
      );
      const result = JSON.parse(
        readFileSync(join(tempRoot, '.publish-result.json'), 'utf8'),
      );
      assert.equal(result.published, true);
      assert.deepEqual(result.errors, []);
      for (const pkg of [endpointPkg, clientPkg]) {
        assert.equal(result.packages[pkg.name].status, 'published');
        assert.deepEqual(result.packages[pkg.name].errors, []);
      }
      const resultText = JSON.stringify(result);
      assert.equal(resultText.includes('No usable architectures'), false);
      assert.equal(stderr.text().includes('No usable architectures'), false);
    } finally {
      cleanupDirectories(recording.created);
      if (tempRoot) {
        rmSync(tempRoot, { recursive: true, force: true });
      }
      if (signingKey) {
        stopGnupg(signingKey.gnupgHome);
      }
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test('main_publish_missing_signing_key_writes_result', async () => {
  const directory = makeTempDir();
  const recording = makeRecordingTempDir();
  let tempRoot = null;
  try {
    const versions = {
      trusttunnel: { version: '1.3.1', revision: 1 },
    };
    const assets = {};
    tempRoot = createTempRoot({ versions, assets });
    const versionsBefore = readFileSync(join(tempRoot, 'versions.json'), 'utf8');
    const assetsBefore = readFileSync(join(tempRoot, 'assets.json'), 'utf8');
    const siteDir = join(directory, 'site');
    const stdout = captureStream();
    const stderr = captureStream();
    let fetchCalled = false;
    const code = await main(
      ['--root', tempRoot, '--publish', '--sign', '--site', siteDir],
      {
        fetchImpl: async () => {
          fetchCalled = true;
          throw new Error('fetch must not be called');
        },
        privateKey: '',
        makeTempDir: recording.makeTempDir,
        stdout,
        stderr,
      },
    );
    assert.equal(code, 1);
    assert.equal(fetchCalled, false);
    assert.ok(
      stderr.text().includes('RPM_REPO_GPG_PRIVATE_KEY'),
      stderr.text(),
    );
    assert.equal(existsSync(siteDir), false);
    assert.equal(
      readFileSync(join(tempRoot, 'versions.json'), 'utf8'),
      versionsBefore,
    );
    assert.equal(
      readFileSync(join(tempRoot, 'assets.json'), 'utf8'),
      assetsBefore,
    );
    const result = JSON.parse(
      readFileSync(join(tempRoot, '.publish-result.json'), 'utf8'),
    );
    assert.equal(result.published, false);
    assert.deepEqual(result.packages, {});
    assert.ok(
      result.errors.some((message) =>
        message.includes('RPM_REPO_GPG_PRIVATE_KEY'),
      ),
      result.errors.join('\n'),
    );
  } finally {
    cleanupDirectories(recording.created);
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test('main_publish_cli_errors', async () => {
  const directory = makeTempDir();
  try {
    const firstStderr = captureStream();
    const firstCode = await main(['--publish', '--package', 'trusttunnel'], {
      cwd: directory,
      stdout: captureStream(),
      stderr: firstStderr,
    });
    assert.equal(firstCode, 1);
    assert.ok(firstStderr.text().includes('--package'), firstStderr.text());
    assert.ok(firstStderr.text().includes('--publish'), firstStderr.text());
    assert.equal(existsSync(join(directory, '.publish-result.json')), false);

    const secondStderr = captureStream();
    const secondCode = await main(['--publish'], {
      cwd: directory,
      stdout: captureStream(),
      stderr: secondStderr,
    });
    assert.equal(secondCode, 1);
    assert.ok(secondStderr.text().includes('--publish'), secondStderr.text());
    assert.ok(secondStderr.text().includes('--sign'), secondStderr.text());
    assert.equal(existsSync(join(directory, '.publish-result.json')), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
