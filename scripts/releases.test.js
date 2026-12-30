import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  getReleaseByTag,
  listReleases,
  listAssets,
  ensureRelease,
  resolveAssetSha256,
  preflightUploads,
  uploadAsset,
  verifyUploadedAsset,
  downloadAsset,
} from './releases.js';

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

test('request_shapes_and_headers', async () => {
  const repo = 'example/repo';
  const tag = 'trusttunnel-v1.3.1';
  const token = 'test-token';
  const release = { id: 42, tag_name: tag };
  const downloadUrl = 'https://example.com/downloads/trusttunnel-1.3.1-1.x86_64.rpm';
  const asset = {
    name: 'trusttunnel-1.3.1-1.x86_64.rpm',
    browser_download_url: downloadUrl,
  };
  const mock = makeFetch((request) => {
    if (request.url.includes('/releases/tags/')) return jsonResponse(release);
    if (request.url.includes('/releases?per_page=100&page=1')) return jsonResponse([]);
    if (request.url.includes('/releases/42/assets?per_page=100&page=1')) return jsonResponse([]);
    if (request.url === downloadUrl) return bytesResponse(Buffer.from('asset'));
    throw new Error(`Unexpected request: ${request.url}`);
  });

  await listReleases(repo, token, mock.fetchImpl);
  await getReleaseByTag(repo, tag, token, mock.fetchImpl);
  await listAssets(repo, tag, token, mock.fetchImpl);
  await downloadAsset(asset, token, mock.fetchImpl);

  assert.equal(mock.requests.length, 5);
  assert.deepEqual(
    mock.requests.map((request) => request.url),
    [
      `https://api.github.com/repos/${repo}/releases?per_page=100&page=1`,
      `https://api.github.com/repos/${repo}/releases/tags/${tag}`,
      `https://api.github.com/repos/${repo}/releases/tags/${tag}`,
      `https://api.github.com/repos/${repo}/releases/42/assets?per_page=100&page=1`,
      downloadUrl,
    ],
  );
  for (const request of mock.requests) {
    assert.equal(request.method, 'GET');
    assert.equal(request.headers.Accept, 'application/vnd.github+json');
    assert.equal(request.headers['User-Agent'], 'trusttunnel-rpm');
    assert.equal(request.headers.Authorization, `Bearer ${token}`);
  }

  const anonymous = makeFetch(() => jsonResponse([]));
  await listReleases(repo, undefined, anonymous.fetchImpl);
  assert.equal(anonymous.requests.length, 1);
  assert.equal(anonymous.requests[0].headers.Accept, 'application/vnd.github+json');
  assert.equal(anonymous.requests[0].headers['User-Agent'], 'trusttunnel-rpm');
  assert.equal('Authorization' in anonymous.requests[0].headers, false);
});

test('get_release_by_tag_missing', async () => {
  const repo = 'example/repo';
  const tag = 'trusttunnel-v1.3.1';

  const missing = makeFetch(() => jsonResponse({ message: 'Not Found' }, 404));
  assert.equal(await getReleaseByTag(repo, tag, 'token', missing.fetchImpl), null);

  const longBody = 'A'.repeat(500);
  const failing = makeFetch(() => jsonResponse(longBody, 500));
  await assert.rejects(getReleaseByTag(repo, tag, 'token', failing.fetchImpl), (error) => {
    assert.match(error.message, /500/);
    assert.ok(error.message.includes('A'.repeat(300)));
    assert.equal(error.message.includes('A'.repeat(301)), false);
    return true;
  });

  const release = { id: 9, tag_name: tag, name: 'TrustTunnel' };
  const found = makeFetch(() => jsonResponse(release));
  assert.deepEqual(await getReleaseByTag(repo, tag, 'token', found.fetchImpl), release);
});

test('ensure_release_existing', async () => {
  const release = { id: 3, tag_name: 'trusttunnel-v1.3.1' };
  const mock = makeFetch((request) => {
    if (request.url.includes('/releases/tags/')) return jsonResponse(release);
    throw new Error(`Unexpected request: ${request.url}`);
  });
  const result = await ensureRelease(
    'example/repo',
    'trusttunnel-v1.3.1',
    'trusttunnel-v1.3.1',
    'token',
    mock.fetchImpl,
  );
  assert.deepEqual(result, release);
  assert.equal(mock.requests.length, 1);
  assert.equal(mock.requests.some((request) => request.method === 'POST'), false);
});

test('ensure_release_creates', async () => {
  const repo = 'example/repo';
  const tag = 'trusttunnel-v1.3.1';
  const name = 'trusttunnel-v1.3.1';
  const created = { id: 7, tag_name: tag, name };
  const mock = makeFetch((request) => {
    if (request.method === 'POST') return jsonResponse(created, 201);
    if (request.url.endsWith(`/releases/tags/${tag}`)) {
      return jsonResponse({ message: 'Not Found' }, 404);
    }
    throw new Error(`Unexpected request: ${request.method} ${request.url}`);
  });
  const result = await ensureRelease(repo, tag, name, 'token', mock.fetchImpl);
  assert.deepEqual(result, created);
  assert.equal(mock.requests.length, 2);
  const post = mock.requests[1];
  assert.equal(post.method, 'POST');
  assert.equal(post.url, `https://api.github.com/repos/${repo}/releases`);
  assert.equal(post.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(post.body), {
    tag_name: tag,
    name,
    draft: false,
    prerelease: false,
  });
});

test('ensure_release_refetches_after_422', async () => {
  const repo = 'example/repo';
  const tag = 'trusttunnel-v1.3.1';
  const name = 'trusttunnel-v1.3.1';
  const existing = { id: 5, tag_name: tag, name };
  let created = false;
  const mock = makeFetch((request) => {
    if (request.method === 'POST') {
      created = true;
      return jsonResponse({ message: 'Validation Failed' }, 422);
    }
    if (created) return jsonResponse(existing);
    return jsonResponse({ message: 'Not Found' }, 404);
  });
  const result = await ensureRelease(repo, tag, name, 'token', mock.fetchImpl);
  assert.deepEqual(result, existing);
  assert.equal(mock.requests.length, 3);
  assert.deepEqual(
    mock.requests.map((request) => request.method),
    ['GET', 'POST', 'GET'],
  );
  assert.equal(mock.requests[0].url, `https://api.github.com/repos/${repo}/releases/tags/${tag}`);
  assert.equal(mock.requests[1].url, `https://api.github.com/repos/${repo}/releases`);
  assert.equal(mock.requests[2].url, `https://api.github.com/repos/${repo}/releases/tags/${tag}`);

  const alwaysMissing = makeFetch((request) => {
    if (request.method === 'POST') {
      return jsonResponse({ message: 'Validation Failed' }, 422);
    }
    return jsonResponse({ message: 'Not Found' }, 404);
  });
  await assert.rejects(
    ensureRelease(repo, tag, name, 'token', alwaysMissing.fetchImpl),
    (error) => {
      assert.match(error.message, /422/);
      assert.ok(error.message.includes(tag));
      assert.ok(error.message.includes(`https://api.github.com/repos/${repo}/releases`));
      return true;
    },
  );
  assert.equal(alwaysMissing.requests.length, 3);
});

test('list_releases_paginates', async () => {
  const pageOne = Array.from({ length: 100 }, (_, index) => ({ id: index + 1 }));
  const pageTwo = [{ id: 101 }];
  const mock = makeFetch((request) => {
    if (request.url.endsWith('page=1')) return jsonResponse(pageOne);
    if (request.url.endsWith('page=2')) return jsonResponse(pageTwo);
    throw new Error(`Unexpected request: ${request.url}`);
  });
  const releases = await listReleases('example/repo', 'token', mock.fetchImpl);
  assert.equal(mock.requests.length, 2);
  assert.deepEqual(
    mock.requests.map((request) => request.url),
    [
      'https://api.github.com/repos/example/repo/releases?per_page=100&page=1',
      'https://api.github.com/repos/example/repo/releases?per_page=100&page=2',
    ],
  );
  assert.equal(releases.length, 101);
  assert.equal(releases[0].id, 1);
  assert.equal(releases[99].id, 100);
  assert.equal(releases[100].id, 101);
});

test('list_assets_paginates', async () => {
  const repo = 'example/repo';
  const tag = 'trusttunnel-v1.3.1';
  const pageOne = Array.from({ length: 100 }, (_, index) => ({
    id: index + 1,
    name: `asset-${index}`,
  }));
  const pageTwo = [{ id: 101, name: 'asset-100' }];
  const mock = makeFetch((request) => {
    if (request.url.endsWith(`/releases/tags/${tag}`)) {
      return jsonResponse({ id: 5, tag_name: tag });
    }
    if (request.url.endsWith('/releases/5/assets?per_page=100&page=1')) {
      return jsonResponse(pageOne);
    }
    if (request.url.endsWith('/releases/5/assets?per_page=100&page=2')) {
      return jsonResponse(pageTwo);
    }
    throw new Error(`Unexpected request: ${request.url}`);
  });
  const assets = await listAssets(repo, tag, 'token', mock.fetchImpl);
  assert.equal(mock.requests.length, 3);
  assert.deepEqual(
    mock.requests.map((request) => request.url),
    [
      `https://api.github.com/repos/${repo}/releases/tags/${tag}`,
      `https://api.github.com/repos/${repo}/releases/5/assets?per_page=100&page=1`,
      `https://api.github.com/repos/${repo}/releases/5/assets?per_page=100&page=2`,
    ],
  );
  assert.equal(assets.length, 101);
  assert.equal(assets[0].id, 1);
  assert.equal(assets[99].id, 100);
  assert.equal(assets[100].id, 101);

  const missingTag = makeFetch((request) => {
    assert.equal(request.url, `https://api.github.com/repos/${repo}/releases/tags/${tag}`);
    return jsonResponse({ message: 'Not Found' }, 404);
  });
  assert.deepEqual(await listAssets(repo, tag, 'token', missingTag.fetchImpl), []);
  assert.equal(missingTag.requests.length, 1);
});

test('resolve_asset_sha256_from_api', async () => {
  const hex = '0123456789abcdef'.repeat(4);
  let called = false;
  const fetchImpl = async () => {
    called = true;
    throw new Error('fetch must not be called');
  };
  const asset = {
    name: 'trusttunnel-1.3.1-1.x86_64.rpm',
    digest: `sha256:${hex}`,
    browser_download_url: 'https://example.com/asset.rpm',
  };
  assert.equal(await resolveAssetSha256(asset, 'token', fetchImpl), hex);
  assert.equal(called, false);
});

test('resolve_asset_sha256_from_download', async () => {
  const bytes = Buffer.from('some asset bytes');
  const expected = createHash('sha256').update(bytes).digest('hex');
  const digests = [undefined, 'sha256:not-hex', `md5:${'a'.repeat(32)}`];
  for (const digest of digests) {
    const url = `https://example.com/${digest === undefined ? 'missing' : 'malformed'}.rpm`;
    const mock = makeFetch(() => bytesResponse(bytes));
    const asset = {
      name: 'trusttunnel-1.3.1-1.x86_64.rpm',
      browser_download_url: url,
      ...(digest === undefined ? {} : { digest }),
    };
    assert.equal(await resolveAssetSha256(asset, 'token', mock.fetchImpl), expected);
    assert.equal(mock.requests.length, 1);
    assert.equal(mock.requests[0].url, url);
    assert.equal(mock.requests[0].method, 'GET');
  }
});

test('preflight_marks_uploads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trusttunnel-releases-'));
  try {
    const firstPath = join(dir, 'trusttunnel-1.3.1-1.x86_64.rpm');
    const secondPath = join(dir, 'trusttunnel-client-1.3.0-1.aarch64.rpm');
    writeFileSync(firstPath, 'first');
    writeFileSync(secondPath, 'second');
    const planned = [
      {
        packageName: 'trusttunnel',
        tag: 'trusttunnel-v1.3.1',
        name: 'trusttunnel-1.3.1-1.x86_64.rpm',
        filePath: firstPath,
      },
      {
        packageName: 'trusttunnel-client',
        tag: 'trusttunnel-client-v1.3.0',
        name: 'trusttunnel-client-1.3.0-1.aarch64.rpm',
        filePath: secondPath,
      },
    ];
    const mock = makeFetch((request) => {
      if (request.url.includes('/releases/tags/')) return jsonResponse({ id: 1 });
      if (request.url.includes('/assets?')) return jsonResponse([]);
      throw new Error(`Unexpected request: ${request.url}`);
    });
    const result = await preflightUploads('example/repo', planned, 'token', mock.fetchImpl);
    assert.deepEqual(result, [
      { ...planned[0], action: 'upload' },
      { ...planned[1], action: 'upload' },
    ]);
    assert.equal(result[0].packageName, 'trusttunnel');
    assert.equal(result[1].packageName, 'trusttunnel-client');
    assert.equal(mock.requests.some((request) => request.method === 'POST'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preflight_skips_matching_asset', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trusttunnel-releases-'));
  try {
    const name = 'trusttunnel-1.3.1-1.x86_64.rpm';
    const filePath = join(dir, name);
    const bytes = Buffer.from('matching asset bytes');
    writeFileSync(filePath, bytes);
    const localHex = createHash('sha256').update(bytes).digest('hex');
    const downloadUrl = 'https://example.com/never-download.rpm';
    const existing = {
      id: 11,
      name,
      digest: `sha256:${localHex}`,
      browser_download_url: downloadUrl,
    };
    const planned = [
      { packageName: 'trusttunnel', tag: 'trusttunnel-v1.3.1', name, filePath },
    ];
    const mock = makeFetch((request) => {
      if (request.url.includes('/releases/tags/')) return jsonResponse({ id: 5 });
      if (request.url.includes('/releases/5/assets?')) return jsonResponse([existing]);
      if (request.url === downloadUrl) throw new Error('asset must not be downloaded');
      throw new Error(`Unexpected request: ${request.url}`);
    });
    const result = await preflightUploads('example/repo', planned, 'token', mock.fetchImpl);
    assert.deepEqual(result, [{ ...planned[0], action: 'skip' }]);
    assert.equal(mock.requests.some((request) => request.method === 'POST'), false);
    assert.equal(mock.requests.some((request) => request.url === downloadUrl), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preflight_conflict_fails_before_any_upload', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trusttunnel-releases-'));
  try {
    const firstName = 'trusttunnel-1.3.1-1.x86_64.rpm';
    const secondName = 'trusttunnel-client-1.3.0-1.x86_64.rpm';
    const firstPath = join(dir, firstName);
    const secondPath = join(dir, secondName);
    writeFileSync(firstPath, 'first bytes');
    const secondBytes = Buffer.from('local client bytes');
    writeFileSync(secondPath, secondBytes);
    const localHex = createHash('sha256').update(secondBytes).digest('hex');
    const existingHex = 'b'.repeat(64);
    assert.notEqual(localHex, existingHex);
    const planned = [
      { packageName: 'trusttunnel', tag: 'trusttunnel-v1.3.1', name: firstName, filePath: firstPath },
      {
        packageName: 'trusttunnel-client',
        tag: 'trusttunnel-client-v1.3.0',
        name: secondName,
        filePath: secondPath,
      },
    ];
    const existing = {
      id: 22,
      name: secondName,
      digest: `sha256:${existingHex}`,
    };
    const mock = makeFetch((request) => {
      if (request.url.endsWith('/releases/tags/trusttunnel-v1.3.1')) {
        return jsonResponse({ id: 11 });
      }
      if (request.url.endsWith('/releases/tags/trusttunnel-client-v1.3.0')) {
        return jsonResponse({ id: 22 });
      }
      if (request.url.includes('/releases/11/assets?')) return jsonResponse([]);
      if (request.url.includes('/releases/22/assets?')) return jsonResponse([existing]);
      throw new Error(`Unexpected request: ${request.url}`);
    });
    await assert.rejects(
      preflightUploads('example/repo', planned, 'token', mock.fetchImpl),
      (error) => {
        assert.ok(error.message.includes(secondName));
        assert.ok(error.message.includes(localHex));
        assert.ok(error.message.includes(existingHex));
        return true;
      },
    );
    assert.equal(mock.requests.some((request) => request.method === 'POST'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('preflight_resolves_existing_digest_from_download', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trusttunnel-releases-'));
  try {
    const name = 'trusttunnel-1.3.1-1.x86_64.rpm';
    const filePath = join(dir, name);
    const localBytes = Buffer.from('local asset bytes');
    writeFileSync(filePath, localBytes);
    const localHex = createHash('sha256').update(localBytes).digest('hex');
    const planned = [
      { packageName: 'trusttunnel', tag: 'trusttunnel-v1.3.1', name, filePath },
    ];

    const matchingUrl = 'https://example.com/matching.rpm';
    const matchingMock = makeFetch((request) => {
      if (request.url.includes('/releases/tags/')) return jsonResponse({ id: 9 });
      if (request.url.includes('/releases/9/assets?')) {
        return jsonResponse([
          { id: 91, name, digest: 'sha256:invalid', browser_download_url: matchingUrl },
        ]);
      }
      if (request.url === matchingUrl) return bytesResponse(localBytes);
      throw new Error(`Unexpected request: ${request.url}`);
    });
    const skipped = await preflightUploads('example/repo', planned, 'token', matchingMock.fetchImpl);
    assert.deepEqual(skipped, [{ ...planned[0], action: 'skip' }]);
    assert.equal(matchingMock.requests.some((request) => request.url === matchingUrl), true);

    const differentBytes = Buffer.from('different asset bytes');
    const differentHex = createHash('sha256').update(differentBytes).digest('hex');
    const differentUrl = 'https://example.com/different.rpm';
    const differentMock = makeFetch((request) => {
      if (request.url.includes('/releases/tags/')) return jsonResponse({ id: 9 });
      if (request.url.includes('/releases/9/assets?')) {
        return jsonResponse([{ id: 91, name, browser_download_url: differentUrl }]);
      }
      if (request.url === differentUrl) return bytesResponse(differentBytes);
      throw new Error(`Unexpected request: ${request.url}`);
    });
    await assert.rejects(
      preflightUploads('example/repo', planned, 'token', differentMock.fetchImpl),
      (error) => {
        assert.ok(error.message.includes(name));
        assert.ok(error.message.includes(localHex));
        assert.ok(error.message.includes(differentHex));
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('upload_asset_posts_file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'trusttunnel-releases-'));
  try {
    const name = 'trusttunnel-1.3.1-1.x86_64.rpm';
    const filePath = join(dir, name);
    const bytes = Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x42]);
    writeFileSync(filePath, bytes);
    const repo = 'example/repo';
    const uploaded = { id: 99, name, digest: `sha256:${'0'.repeat(64)}` };
    const mock = makeFetch((request) => {
      if (
        request.method === 'POST' &&
        request.url.startsWith(
          `https://uploads.github.com/repos/${repo}/releases/42/assets?name=`,
        )
      ) {
        return jsonResponse(uploaded, 201);
      }
      throw new Error(`Unexpected request: ${request.method} ${request.url}`);
    });
    const result = await uploadAsset(repo, { id: 42 }, filePath, 'token', mock.fetchImpl);
    assert.deepEqual(result, uploaded);
    assert.equal(mock.requests.length, 1);
    const request = mock.requests[0];
    assert.equal(request.method, 'POST');
    assert.equal(
      request.url,
      `https://uploads.github.com/repos/${repo}/releases/42/assets?name=${encodeURIComponent(basename(filePath))}`,
    );
    assert.equal(request.headers.Accept, 'application/vnd.github+json');
    assert.equal(request.headers['User-Agent'], 'trusttunnel-rpm');
    assert.equal(request.headers.Authorization, 'Bearer token');
    assert.equal(request.headers['Content-Type'], 'application/octet-stream');
    assert.ok(Buffer.isBuffer(request.body));
    assert.equal(request.body.equals(bytes), true);

    const failing = makeFetch(() => jsonResponse('upload failed badly', 500));
    await assert.rejects(
      uploadAsset(repo, { id: 42 }, filePath, 'token', failing.fetchImpl),
      (error) => {
        assert.match(error.message, /500/);
        assert.ok(error.message.includes('upload failed badly'));
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verify_uploaded_asset', async () => {
  const localHex = 'c'.repeat(64);
  const name = 'trusttunnel-1.3.1-1.x86_64.rpm';
  let called = false;
  const fetchImpl = async () => {
    called = true;
    throw new Error('fetch must not be called');
  };
  const matching = {
    name,
    digest: `sha256:${localHex}`,
    browser_download_url: 'https://example.com/asset.rpm',
  };
  assert.equal(await verifyUploadedAsset(matching, localHex, 'token', fetchImpl), localHex);
  assert.equal(called, false);

  const remoteHex = 'd'.repeat(64);
  const mismatched = {
    name,
    digest: `sha256:${remoteHex}`,
    browser_download_url: 'https://example.com/asset.rpm',
  };
  await assert.rejects(
    verifyUploadedAsset(mismatched, localHex, 'token', fetchImpl),
    (error) => {
      assert.ok(error.message.includes(name));
      assert.ok(error.message.includes(localHex));
      assert.ok(error.message.includes(remoteHex));
      return true;
    },
  );
  assert.equal(called, false);
});

test('download_asset_returns_bytes', async () => {
  const bytes = Buffer.from([0x00, 0xff, 0x10, 0x42, 0x7f]);
  const url = 'https://example.com/asset.rpm';
  const mock = makeFetch(() => bytesResponse(bytes));
  const result = await downloadAsset(
    { name: 'trusttunnel-1.3.1-1.x86_64.rpm', browser_download_url: url },
    'token',
    mock.fetchImpl,
  );
  assert.ok(Buffer.isBuffer(result));
  assert.equal(result.equals(bytes), true);
  assert.equal(mock.requests[0].url, url);
  assert.equal(mock.requests[0].method, 'GET');

  const failing = makeFetch(() => jsonResponse('gateway timeout', 504));
  await assert.rejects(
    downloadAsset(
      { name: 'trusttunnel-1.3.1-1.x86_64.rpm', browser_download_url: url },
      'token',
      failing.fetchImpl,
    ),
    (error) => {
      assert.match(error.message, /504/);
      assert.ok(error.message.includes('gateway timeout'));
      return true;
    },
  );
});

test('download_asset_requires_url', async () => {
  let called = false;
  const fetchImpl = async () => {
    called = true;
    throw new Error('fetch must not be called');
  };
  await assert.rejects(
    downloadAsset({ name: 'trusttunnel-1.3.1-1.x86_64.rpm' }, 'token', fetchImpl),
    /browser_download_url/,
  );
  assert.equal(called, false);
});
