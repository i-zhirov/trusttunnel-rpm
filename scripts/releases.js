import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

const apiBase = 'https://api.github.com';
const uploadBase = 'https://uploads.github.com';
const pageSize = 100;
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const digestPrefix = 'sha256:';

function requestHeaders(token, extra = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'trusttunnel-rpm',
    ...extra,
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function responseError(context, response) {
  const body = await response.text();
  return new Error(
    `GitHub request failed: ${context} returned HTTP ${response.status}: ${body.slice(0, 300)}`,
  );
}

export async function getReleaseByTag(repo, tag, token, fetchImpl = fetch) {
  const url = `${apiBase}/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`;
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: requestHeaders(token),
  });
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw await responseError(`GET ${url}`, response);
  }
  return response.json();
}

export async function listReleases(repo, token, fetchImpl = fetch) {
  const releases = [];
  for (let page = 1; ; page += 1) {
    const url = `${apiBase}/repos/${repo}/releases?per_page=${pageSize}&page=${page}`;
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: requestHeaders(token),
    });
    if (!response.ok) {
      throw await responseError(`GET ${url}`, response);
    }
    const items = await response.json();
    releases.push(...items);
    if (items.length < pageSize) {
      break;
    }
  }
  return releases;
}

export async function listAssets(repo, tag, token, fetchImpl = fetch) {
  const release = await getReleaseByTag(repo, tag, token, fetchImpl);
  if (!release) {
    return [];
  }
  const assets = [];
  for (let page = 1; ; page += 1) {
    const url = `${apiBase}/repos/${repo}/releases/${release.id}/assets?per_page=${pageSize}&page=${page}`;
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: requestHeaders(token),
    });
    if (!response.ok) {
      throw await responseError(`GET ${url}`, response);
    }
    const items = await response.json();
    assets.push(...items);
    if (items.length < pageSize) {
      break;
    }
  }
  return assets;
}

export async function ensureRelease(repo, tag, name, token, fetchImpl = fetch) {
  const existing = await getReleaseByTag(repo, tag, token, fetchImpl);
  if (existing) {
    return existing;
  }
  const url = `${apiBase}/repos/${repo}/releases`;
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: requestHeaders(token, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      tag_name: tag,
      name,
      draft: false,
      prerelease: false,
    }),
  });
  if (response.ok) {
    return response.json();
  }
  if (response.status === 422) {
    const refetched = await getReleaseByTag(repo, tag, token, fetchImpl);
    if (refetched) {
      return refetched;
    }
    throw await responseError(`POST ${url} for tag ${tag}`, response);
  }
  throw await responseError(`POST ${url}`, response);
}

export async function resolveAssetSha256(asset, token, fetchImpl = fetch) {
  if (typeof asset?.digest === 'string' && digestPattern.test(asset.digest)) {
    return asset.digest.slice(digestPrefix.length);
  }
  const bytes = await downloadAsset(asset, token, fetchImpl);
  return sha256Hex(bytes);
}

export async function preflightUploads(repo, plannedAssets, token, fetchImpl = fetch) {
  const results = [];
  const assetsByTag = new Map();
  for (const planned of plannedAssets) {
    let assets = assetsByTag.get(planned.tag);
    if (!assets) {
      assets = await listAssets(repo, planned.tag, token, fetchImpl);
      assetsByTag.set(planned.tag, assets);
    }
    const existing = assets.find((asset) => asset?.name === planned.name);
    if (!existing) {
      results.push({
        packageName: planned.packageName,
        tag: planned.tag,
        name: planned.name,
        filePath: planned.filePath,
        action: 'upload',
      });
      continue;
    }
    const localSha256 = sha256Hex(readFileSync(planned.filePath));
    const existingSha256 = await resolveAssetSha256(existing, token, fetchImpl);
    if (existingSha256 !== localSha256) {
      throw new Error(
        `Asset conflict for ${planned.name}: existing digest sha256:${existingSha256}, local digest sha256:${localSha256}`,
      );
    }
    results.push({
      packageName: planned.packageName,
      tag: planned.tag,
      name: planned.name,
      filePath: planned.filePath,
      action: 'skip',
    });
  }
  return results;
}

export async function uploadAsset(repo, release, filePath, token, fetchImpl = fetch) {
  const fileName = basename(filePath);
  const url = `${uploadBase}/repos/${repo}/releases/${release.id}/assets?name=${encodeURIComponent(fileName)}`;
  const body = readFileSync(filePath);
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: requestHeaders(token, {
      'Content-Type': 'application/octet-stream',
    }),
    body,
  });
  if (!response.ok) {
    throw await responseError(`POST ${url}`, response);
  }
  return response.json();
}

export async function verifyUploadedAsset(asset, localSha256, token, fetchImpl = fetch) {
  const remoteSha256 = await resolveAssetSha256(asset, token, fetchImpl);
  if (remoteSha256 !== localSha256) {
    throw new Error(
      `Uploaded asset ${asset.name} digest mismatch: remote digest sha256:${remoteSha256}, local digest sha256:${localSha256}`,
    );
  }
  return remoteSha256;
}

export async function downloadAsset(asset, token, fetchImpl = fetch) {
  const url = asset?.browser_download_url;
  if (typeof url !== 'string' || url.length === 0) {
    throw new Error(`Asset ${asset?.name ?? '<unknown>'} has no browser_download_url`);
  }
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: requestHeaders(token),
  });
  if (!response.ok) {
    throw await responseError(`GET ${url}`, response);
  }
  const buffer = await response.arrayBuffer();
  return Buffer.from(buffer);
}
