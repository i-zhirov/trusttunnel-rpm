const arches = {
  x86_64: /-linux-x86_64\.tar\.gz$/,
  aarch64: /-linux-aarch64\.tar\.gz$/,
};

export const packages = [
  {
    name: 'trusttunnel',
    upstreamRepo: 'TrustTunnel/TrustTunnel',
    binary: 'trusttunnel_endpoint',
    arches,
    revision: 1,
    upstreamFingerprint: '28645AC9776EC4C00BCE2AFC0FE641E7235E2EC6',
    homepage: 'https://github.com/TrustTunnel/TrustTunnel',
    license: 'Apache-2.0',
    summary: 'TrustTunnel endpoint',
    requires: ['Requires(pre): shadow-utils'],
    recommends: [],
    spec: 'packaging/trusttunnel/package.spec.in',
  },
  {
    name: 'trusttunnel-client',
    upstreamRepo: 'TrustTunnel/TrustTunnelClient',
    binary: 'trusttunnel_client',
    arches,
    revision: 1,
    upstreamFingerprint: '28645AC9776EC4C00BCE2AFC0FE641E7235E2EC6',
    homepage: 'https://github.com/TrustTunnel/TrustTunnelClient',
    license: 'Apache-2.0',
    summary: 'TrustTunnel VPN client',
    requires: ['Requires: ca-certificates, iproute'],
    recommends: ['Recommends: systemd-resolved'],
    spec: 'packaging/trusttunnel-client/package.spec.in',
  },
];

const upstreamTagPattern = /^v(\d+\.\d+\.\d+)$/;

const digestPattern = /^sha256:[0-9a-f]{64}$/;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function parseUpstreamTag(tag) {
  if (typeof tag !== 'string') {
    throw new Error(`Invalid upstream tag: ${String(tag)}`);
  }
  const match = upstreamTagPattern.exec(tag);
  if (!match) {
    throw new Error(`Invalid upstream tag: ${tag}`);
  }
  return match[1];
}

export function rpmFileName(pkg, version, release, arch) {
  return `${pkg.name}-${version}-${release}.${arch}.rpm`;
}

export function requiredAssetName(pkg, version, release, arch) {
  return rpmFileName(pkg, version, release, arch);
}

export function compareVersions(a, b) {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    const leftPart = left[index] ?? 0;
    const rightPart = right[index] ?? 0;
    if (leftPart !== rightPart) {
      return leftPart - rightPart;
    }
  }
  return 0;
}

export function compareRevisions(a, b) {
  return a - b;
}

export function parseOwnAssetName(name, pkg) {
  if (typeof name !== 'string') {
    return null;
  }
  const archPattern = Object.keys(pkg.arches).map(escapeRegExp).join('|');
  const pattern = new RegExp(
    `^${escapeRegExp(pkg.name)}-(\\d+\\.\\d+\\.\\d+)-(\\d+)\\.(${archPattern})\\.rpm$`,
  );
  const match = pattern.exec(name);
  if (!match) {
    return null;
  }
  return {
    version: match[1],
    revision: Number(match[2]),
    arch: match[3],
  };
}

export function selectAsset(release, pkg, arch) {
  if (!Object.prototype.hasOwnProperty.call(pkg.arches, arch)) {
    throw new Error(`Unsupported architecture ${arch} for ${pkg.name}`);
  }
  const pattern = pkg.arches[arch];
  const assets = release?.assets ?? [];
  const matches = assets.filter(
    (asset) => typeof asset?.name === 'string' && pattern.test(asset.name),
  );
  if (matches.length === 0) {
    return null;
  }
  if (matches.length > 1) {
    const names = matches.map((asset) => asset.name).join(', ');
    throw new Error(`Multiple upstream assets match ${pkg.name} ${arch}: ${names}`);
  }
  return matches[0];
}

export function selectRetainedAssets(releases, pkg) {
  const byVersion = new Map();
  for (const release of releases ?? []) {
    for (const asset of release?.assets ?? []) {
      const parsed = parseOwnAssetName(asset?.name, pkg);
      if (!parsed) {
        continue;
      }
      let entries = byVersion.get(parsed.version);
      if (!entries) {
        entries = [];
        byVersion.set(parsed.version, entries);
      }
      entries.push({
        name: asset.name,
        revision: parsed.revision,
        arch: parsed.arch,
        asset,
      });
    }
  }

  const versions = [...byVersion.keys()]
    .sort((left, right) => compareVersions(right, left))
    .slice(0, 3);

  return versions.map((version) => {
    const assets = [...byVersion.get(version)].sort((left, right) => {
      const byRevision = compareRevisions(right.revision, left.revision);
      if (byRevision !== 0) {
        return byRevision;
      }
      if (left.arch < right.arch) {
        return -1;
      }
      if (left.arch > right.arch) {
        return 1;
      }
      return 0;
    });
    return { version, assets };
  });
}

export function validateDigest(digest) {
  if (typeof digest !== 'string' || !digestPattern.test(digest)) {
    throw new Error(`Invalid sha256 digest: ${String(digest)}`);
  }
  return digest;
}
