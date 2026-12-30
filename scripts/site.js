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
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { keyInstallPath, repoFileName } from './config.js';
import {
  compareRevisions,
  compareVersions,
  packages,
  parseOwnAssetName,
} from './packages.js';
import { signRpm, verifyRpmSignature } from './rpm.js';

const placeholderPattern =
  /__(?:VERSIONS|KEY_URL|KEY_FINGERPRINT|KEY_INSTALL_PATH|REPO_FILE_URL|INSTALL_COMMANDS)__/g;

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderLandingPage(template, data) {
  const versions = data.versions ?? {};
  const keyUrl = data.keyUrl ?? '';
  const keyInstallPath = data.keyInstallPath ?? '';
  const repoFileUrl = data.repoFileUrl ?? '';
  const repoFileName = data.repoFileName ?? '';
  const fingerprint = data.fingerprint ?? '';

  const rows = Object.entries(versions)
    .map(([name, list]) => {
      const joined = Array.isArray(list) ? list.join(', ') : String(list);
      return `<tr><td>${escapeHtml(name)}</td><td>${escapeHtml(joined)}</td></tr>`;
    })
    .join('\n');

  const installCommands = [
    `sudo curl -fsSL ${keyUrl} -o ${keyInstallPath}`,
    `sudo curl -fsSL ${repoFileUrl} -o /etc/yum.repos.d/${repoFileName}`,
    `sudo rpm --import ${keyInstallPath}`,
    'sudo dnf makecache',
    'sudo dnf install trusttunnel-client trusttunnel',
  ].join('\n');

  const replacements = {
    __VERSIONS__: rows,
    __KEY_URL__: escapeHtml(keyUrl),
    __KEY_FINGERPRINT__: escapeHtml(fingerprint),
    __KEY_INSTALL_PATH__: escapeHtml(keyInstallPath),
    __REPO_FILE_URL__: escapeHtml(repoFileUrl),
    __INSTALL_COMMANDS__: escapeHtml(installCommands),
  };

  return template.replace(placeholderPattern, (placeholder) => replacements[placeholder]);
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function runCommand(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  return { result, output };
}

function deriveVersions(entries) {
  const result = {};
  for (const pkg of packages) {
    const labels = new Map();
    for (const entry of entries) {
      if (entry.pkg.name !== pkg.name) {
        continue;
      }
      labels.set(`${entry.version}-${entry.revision}`, {
        version: entry.version,
        revision: entry.revision,
      });
    }
    result[pkg.name] = [...labels.entries()]
      .sort((left, right) => {
        const byVersion = compareVersions(right[1].version, left[1].version);
        if (byVersion !== 0) {
          return byVersion;
        }
        return compareRevisions(right[1].revision, left[1].revision);
      })
      .map(([label]) => label);
  }
  return result;
}

function exportSigningKey(stagingDir, keyPath, signer, gpgEnv) {
  const exported = runCommand(
    'gpg',
    ['--batch', '--export', '--armor', signer.keyId],
    { env: gpgEnv },
  );
  if (exported.result.error) {
    throw new Error(
      `gpg export failed for key ${signer.keyId}: ${exported.result.error.message}`,
    );
  }
  if (exported.result.status !== 0) {
    throw new Error(
      `gpg export failed for key ${signer.keyId}: exit ${
        exported.result.status
      }: ${exported.output.slice(-2000)}`,
    );
  }
  const armored = exported.result.stdout ?? '';
  if (!armored.includes('-----BEGIN PGP PUBLIC KEY BLOCK-----')) {
    throw new Error(
      `gpg export failed for key ${signer.keyId}: no public key exported`,
    );
  }
  const destination = join(stagingDir, keyPath);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, armored);

  const listed = runCommand(
    'gpg',
    ['--batch', '--with-colons', '--fingerprint', signer.keyId],
    { env: gpgEnv },
  );
  if (listed.result.error) {
    throw new Error(
      `gpg fingerprint failed for key ${signer.keyId}: ${listed.result.error.message}`,
    );
  }
  if (listed.result.status !== 0) {
    throw new Error(
      `gpg fingerprint failed for key ${signer.keyId}: exit ${
        listed.result.status
      }: ${listed.output.slice(-2000)}`,
    );
  }
  const fingerprintLine = (listed.result.stdout ?? '')
    .split(/\r?\n/)
    .find((line) => line.startsWith('fpr:'));
  const fingerprint = fingerprintLine?.split(':')[9];
  if (!fingerprint) {
    throw new Error(
      `gpg fingerprint failed for key ${signer.keyId}: no fingerprint listed`,
    );
  }
  return fingerprint.toUpperCase();
}

export function assembleSite({
  rpms,
  expectedDigests,
  siteDir,
  archs,
  keyPath,
  templatePath,
  signer,
  pagesUrl,
  versions,
}) {
  const resolvedSiteDir = resolve(siteDir);
  const entries = [];
  for (const listedPath of rpms ?? []) {
    const rpmPath = resolve(listedPath);
    if (!existsSync(rpmPath)) {
      throw new Error(`missing rpm file: ${rpmPath}`);
    }
    const name = basename(rpmPath);
    let matched = null;
    for (const pkg of packages) {
      const parsed = parseOwnAssetName(name, pkg);
      if (parsed) {
        matched = { pkg, ...parsed };
        break;
      }
    }
    if (!matched) {
      throw new Error(`unknown asset name ${name} (${rpmPath})`);
    }
    if (!archs.includes(matched.arch)) {
      throw new Error(`unindexed architecture ${matched.arch} for ${name}`);
    }
    const expected = expectedDigests?.[name];
    if (expected === undefined || expected === null || expected === '') {
      throw new Error(`missing expected digest for ${name}`);
    }
    if (!/^[0-9a-f]{64}$/.test(expected)) {
      throw new Error(`malformed expected digest for ${name}: ${expected}`);
    }
    const actual = sha256File(rpmPath);
    if (actual !== expected) {
      throw new Error(
        `digest mismatch for ${name}: expected ${expected}, got ${actual}`,
      );
    }
    entries.push({
      rpmPath,
      name,
      pkg: matched.pkg,
      version: matched.version,
      revision: matched.revision,
      arch: matched.arch,
    });
  }

  const missingPackages = packages
    .filter((pkg) => !entries.some((entry) => entry.pkg.name === pkg.name))
    .map((pkg) => pkg.name);
  if (missingPackages.length > 0) {
    throw new Error(
      `no retained rpm assets for packages: ${missingPackages.join(', ')}`,
    );
  }

  const effectiveVersions = versions ?? deriveVersions(entries);
  const gpgEnv = signer?.gnupgHome
    ? { ...process.env, GNUPGHOME: signer.gnupgHome }
    : process.env;
  const parent = dirname(resolvedSiteDir);
  mkdirSync(parent, { recursive: true });
  let stagingDir = null;
  try {
    stagingDir = mkdtempSync(
      join(parent, `.${basename(resolvedSiteDir)}-stage-`),
    );
    for (const entry of entries) {
      cpSync(entry.rpmPath, join(stagingDir, entry.name));
    }

    let fingerprint = null;
    if (signer) {
      fingerprint = exportSigningKey(stagingDir, keyPath, signer, gpgEnv);
      if (signer.signRpms !== false) {
        for (const entry of entries) {
          signRpm(join(stagingDir, entry.name), signer.keyId, gpgEnv);
        }
      }
    }

    const createrepo = runCommand(
      'createrepo_c',
      ['--checksum', 'sha256', '--general-compress-type', 'gz', '.'],
      { cwd: stagingDir },
    );
    if (createrepo.result.error) {
      throw new Error(`createrepo_c failed: ${createrepo.result.error.message}`);
    }
    if (createrepo.result.status !== 0) {
      throw new Error(
        `createrepo_c failed with exit ${
          createrepo.result.status
        }: ${createrepo.output.slice(-2000)}`,
      );
    }

    if (signer) {
      const signed = runCommand(
        'gpg',
        [
          '--batch',
          '--yes',
          '--local-user',
          signer.keyId,
          '--digest-algo',
          'SHA256',
          '--detach-sign',
          '--armor',
          join('repodata', 'repomd.xml'),
        ],
        { cwd: stagingDir, env: gpgEnv },
      );
      if (signed.result.error) {
        throw new Error(
          `gpg sign repodata/repomd.xml failed: ${signed.result.error.message}`,
        );
      }
      if (signed.result.status !== 0) {
        throw new Error(
          `gpg sign repodata/repomd.xml failed with exit ${
            signed.result.status
          }: ${signed.output.slice(-2000)}`,
        );
      }
      const ascPath = join(stagingDir, 'repodata', 'repomd.xml.asc');
      const sigPath = join(stagingDir, 'repodata', 'repomd.xml.sig');
      if (!existsSync(ascPath)) {
        throw new Error(
          'gpg sign repodata/repomd.xml did not create repodata/repomd.xml.asc',
        );
      }
      if (existsSync(sigPath)) {
        throw new Error(
          'gpg sign repodata/repomd.xml created unexpected repodata/repomd.xml.sig',
        );
      }
    }

    writeFileSync(
      join(stagingDir, repoFileName),
      [
        '[trusttunnel]',
        'name=TrustTunnel',
        `baseurl=${pagesUrl}`,
        'enabled=1',
        'gpgcheck=1',
        'repo_gpgcheck=1',
        `gpgkey=file://${keyInstallPath}`,
      ].join('\n') + '\n',
    );

    const template = readFileSync(templatePath, 'utf8');
    const keyUrl = `${pagesUrl}${keyPath}`;
    const repoFileUrl = `${pagesUrl}${repoFileName}`;
    const html = renderLandingPage(template, {
      versions: effectiveVersions,
      keyUrl,
      keyInstallPath,
      repoFileUrl,
      repoFileName,
      fingerprint,
    });
    writeFileSync(join(stagingDir, 'index.html'), html);

    rmSync(resolvedSiteDir, { recursive: true, force: true });
    renameSync(stagingDir, resolvedSiteDir);
    stagingDir = null;
    return { versions: effectiveVersions, fingerprint };
  } catch (error) {
    if (stagingDir) {
      rmSync(stagingDir, { recursive: true, force: true });
    }
    throw error;
  }
}

function parseRepomdEntries(repomdXml) {
  const entries = [];
  const dataPattern = /<data\b([^>]*)>([\s\S]*?)<\/data>/g;
  let match;
  while ((match = dataPattern.exec(repomdXml)) !== null) {
    const attrs = match[1];
    const body = match[2];
    const type = /\btype="([^"]+)"/.exec(attrs)?.[1] ?? '';
    const locationTag = /<location\b[^>]*\/?>/.exec(body)?.[0] ?? '';
    const href = /\bhref="([^"]+)"/.exec(locationTag)?.[1] ?? '';
    const checksumElements = [
      ...body.matchAll(/<checksum\b([^>]*)>([^<]*)<\/checksum>/g),
    ].map((checksumMatch) => ({
      type: /\btype="([^"]+)"/.exec(checksumMatch[1])?.[1] ?? '',
      value: checksumMatch[2].trim(),
    }));
    const sha256 = checksumElements.find(
      (checksum) => checksum.type === 'sha256',
    );
    const sizeMatch = /<size>\s*(\d+)\s*<\/size>/.exec(body);
    entries.push({
      type,
      href,
      checksum: sha256?.value ?? '',
      size: sizeMatch ? Number(sizeMatch[1]) : null,
    });
  }
  return entries;
}

function parsePrimaryMetadata(primaryXml) {
  const result = [];
  const packagePattern = /<package\b[^>]*type="rpm"[^>]*>([\s\S]*?)<\/package>/g;
  let match;
  while ((match = packagePattern.exec(primaryXml)) !== null) {
    const body = match[1];
    const name = /<name>([^<]*)<\/name>/.exec(body)?.[1]?.trim() ?? '';
    const arch = /<arch>([^<]*)<\/arch>/.exec(body)?.[1]?.trim() ?? '';
    const versionTag = /<version\b([^>]*)\/?>/.exec(body)?.[1] ?? '';
    const ver = /\bver="([^"]*)"/.exec(versionTag)?.[1] ?? '';
    const rel = /\brel="([^"]*)"/.exec(versionTag)?.[1] ?? '';
    const checksum =
      /<checksum\b[^>]*type="sha256"[^>]*>([^<]*)<\/checksum>/
        .exec(body)?.[1]
        ?.trim() ?? '';
    const sizeTag = /<size\b[^>]*\/?>/.exec(body)?.[0] ?? '';
    const sizeMatch = /\bpackage="(\d+)"/.exec(sizeTag);
    const locationTag = /<location\b[^>]*\/?>/.exec(body)?.[0] ?? '';
    const href = /\bhref="([^"]+)"/.exec(locationTag)?.[1] ?? '';
    result.push({
      name,
      arch,
      ver,
      rel,
      checksum,
      size: sizeMatch ? Number(sizeMatch[1]) : null,
      href,
    });
  }
  return result;
}

function verifyRepomdSignature(resolvedSiteDir, publicKeyPath) {
  const signaturePath = join(
    resolvedSiteDir,
    'repodata',
    'repomd.xml.asc',
  );
  if (!existsSync(signaturePath)) {
    throw new Error(
      'missing repodata/repomd.xml.asc for repomd.xml signature verification',
    );
  }
  const gnupgHome = mkdtempSync(join(tmpdir(), 'trusttunnel-rpm-gnupg-'));
  chmodSync(gnupgHome, 0o700);
  const gpgEnv = { ...process.env, GNUPGHOME: gnupgHome };
  try {
    const imported = runCommand(
      'gpg',
      ['--batch', '--import', resolve(publicKeyPath)],
      { env: gpgEnv },
    );
    if (imported.result.error) {
      throw new Error(
        `gpg key import failed for repomd.xml signature verification: ${imported.result.error.message}`,
      );
    }
    if (imported.result.status !== 0) {
      throw new Error(
        `gpg key import failed for repomd.xml signature verification: exit ${
          imported.result.status
        }: ${imported.output.slice(-2000)}`,
      );
    }
    const verified = runCommand(
      'gpg',
      [
        '--batch',
        '--verify',
        join('repodata', 'repomd.xml.asc'),
        join('repodata', 'repomd.xml'),
      ],
      { cwd: resolvedSiteDir, env: gpgEnv },
    );
    if (verified.result.error) {
      throw new Error(
        `repomd.xml signature verification failed: ${verified.result.error.message}`,
      );
    }
    if (verified.result.status !== 0) {
      throw new Error(
        `repomd.xml signature verification failed: exit ${
          verified.result.status
        }: ${verified.output.slice(-2000)}`,
      );
    }
  } finally {
    spawnSync('gpgconf', ['--kill', 'all'], { env: gpgEnv });
    rmSync(gnupgHome, { recursive: true, force: true });
  }
}

export function verifySite(siteDir, publicKeyPath) {
  const resolvedSiteDir = resolve(siteDir);
  const repomdPath = join(resolvedSiteDir, 'repodata', 'repomd.xml');
  if (!existsSync(repomdPath)) {
    throw new Error(`missing repodata/repomd.xml in ${resolvedSiteDir}`);
  }

  if (publicKeyPath) {
    verifyRepomdSignature(resolvedSiteDir, publicKeyPath);
  }

  const repomdXml = readFileSync(repomdPath, 'utf8');
  const repomdEntries = parseRepomdEntries(repomdXml);
  if (repomdEntries.length === 0) {
    throw new Error('repomd.xml lists no metadata entries');
  }
  const primaryEntry = repomdEntries.find((entry) => entry.type === 'primary');
  if (!primaryEntry) {
    throw new Error('repomd.xml has no primary metadata entry');
  }

  for (const entry of repomdEntries) {
    const label = entry.href || entry.type || '(unknown)';
    if (!entry.href) {
      throw new Error(
        `repomd.xml entry ${entry.type || '(unknown)'} missing location href`,
      );
    }
    if (!entry.checksum) {
      throw new Error(`repomd.xml entry ${label} missing sha256 checksum`);
    }
    if (!/^[0-9a-f]{64}$/.test(entry.checksum)) {
      throw new Error(
        `repomd.xml entry ${label} malformed sha256 checksum: ${entry.checksum}`,
      );
    }
    if (entry.size === null) {
      throw new Error(`repomd.xml entry ${label} missing size`);
    }
    const metadataPath = join(resolvedSiteDir, entry.href);
    if (!existsSync(metadataPath)) {
      throw new Error(`missing metadata file ${label}`);
    }
    const actualSize = statSync(metadataPath).size;
    if (actualSize !== entry.size) {
      throw new Error(
        `metadata file ${label} size mismatch: expected ${entry.size}, got ${actualSize}`,
      );
    }
    const actualChecksum = sha256File(metadataPath);
    if (actualChecksum !== entry.checksum) {
      throw new Error(
        `metadata file ${label} checksum mismatch: expected ${entry.checksum}, got ${actualChecksum}`,
      );
    }
  }

  const decompressed = runCommand(
    'gzip',
    ['-dc', join(resolvedSiteDir, primaryEntry.href)],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  if (decompressed.result.error) {
    throw new Error(
      `gzip decompress ${primaryEntry.href} failed: ${decompressed.result.error.message}`,
    );
  }
  if (decompressed.result.status !== 0) {
    throw new Error(
      `gzip decompress ${primaryEntry.href} failed with exit ${
        decompressed.result.status
      }: ${decompressed.output.slice(-2000)}`,
    );
  }
  const primaryPackages = parsePrimaryMetadata(decompressed.result.stdout ?? '');

  const rootRpms = readdirSync(resolvedSiteDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.rpm'))
    .map((entry) => entry.name)
    .sort();

  const primaryByHref = new Map();
  for (const packageEntry of primaryPackages) {
    if (!packageEntry.href) {
      throw new Error(
        `primary metadata entry for ${
          packageEntry.name || '(unknown package)'
        } missing location href`,
      );
    }
    const list = primaryByHref.get(packageEntry.href) ?? [];
    list.push(packageEntry);
    primaryByHref.set(packageEntry.href, list);
  }

  for (const [href, list] of primaryByHref) {
    if (!rootRpms.includes(href)) {
      throw new Error(
        `primary metadata references package file ${href} not present at site root`,
      );
    }
    if (list.length !== 1) {
      throw new Error(
        `primary metadata has ${list.length} entries for package file ${href}`,
      );
    }
  }

  for (const rpmName of rootRpms) {
    const list = primaryByHref.get(rpmName);
    if (!list || list.length === 0) {
      throw new Error(`primary metadata missing package file ${rpmName}`);
    }
    const packageEntry = list[0];
    let matched = null;
    for (const pkg of packages) {
      const parsed = parseOwnAssetName(rpmName, pkg);
      if (parsed) {
        matched = { pkg, ...parsed };
        break;
      }
    }
    if (!matched) {
      throw new Error(`unknown package file at site root: ${rpmName}`);
    }
    const rpmPath = join(resolvedSiteDir, rpmName);
    const fields = [
      ['name', matched.pkg.name, packageEntry.name],
      ['version', matched.version, packageEntry.ver],
      ['release', String(matched.revision), packageEntry.rel],
      ['arch', matched.arch, packageEntry.arch],
      ['checksum', sha256File(rpmPath), packageEntry.checksum],
      [
        'size',
        String(statSync(rpmPath).size),
        packageEntry.size === null ? '' : String(packageEntry.size),
      ],
    ];
    for (const [field, expectedValue, actualValue] of fields) {
      if (actualValue !== expectedValue) {
        throw new Error(
          `primary metadata ${field} mismatch for ${rpmName}: expected ${expectedValue}, got ${actualValue}`,
        );
      }
    }
  }

  if (publicKeyPath) {
    for (const rpmName of rootRpms) {
      verifyRpmSignature(join(resolvedSiteDir, rpmName), publicKeyPath);
    }
  }
}
