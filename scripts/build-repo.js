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
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keyPath, pagesUrl } from './config.js';
import {
  packages,
  parseOwnAssetName,
  parseUpstreamTag,
  rpmFileName,
  selectAsset,
  validateDigest,
} from './packages.js';
import {
  buildRpm,
  inspectRpm,
  signRpm,
  verifyRpmSignature,
} from './rpm.js';
import { assembleSite, verifySite } from './site.js';

const apiBase = 'https://api.github.com';

function requestHeaders(token) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'trusttunnel-rpm',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

async function responseError(context, response) {
  let body = '';
  if (typeof response.text === 'function') {
    try {
      body = await response.text();
    } catch {
      body = '';
    }
  }
  const suffix = body ? `: ${body.slice(0, 300)}` : '';
  return new Error(`${context} returned HTTP ${response.status}${suffix}`);
}

function flagValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined) {
    throw new Error(`${flag} needs a value`);
  }
  return value;
}

export function parseArgs(argv = [], cwd = process.cwd()) {
  const result = {
    root: cwd,
    siteDir: null,
    sign: false,
    packageName: null,
    publish: false,
    force: false,
    resultFile: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--root') {
      const value = flagValue(argv, index, argument);
      result.root = resolve(cwd, value);
      index += 1;
    } else if (argument === '--site') {
      const value = flagValue(argv, index, argument);
      result.siteDir = resolve(cwd, value);
      index += 1;
    } else if (argument === '--sign') {
      result.sign = true;
    } else if (argument === '--package') {
      const value = flagValue(argv, index, argument);
      if (!packages.some((pkg) => pkg.name === value)) {
        throw new Error(`unknown package: ${value}`);
      }
      result.packageName = value;
      index += 1;
    } else if (argument === '--publish') {
      result.publish = true;
    } else if (argument === '--force') {
      result.force = true;
    } else if (argument === '--result') {
      const value = flagValue(argv, index, argument);
      result.resultFile = resolve(cwd, value);
      index += 1;
    } else {
      throw new Error(`unknown argument: ${argument}`);
    }
  }
  if (result.packageName && result.publish) {
    throw new Error('--package cannot be used with --publish');
  }
  if (result.publish && !result.sign) {
    throw new Error('--publish requires --sign');
  }
  return result;
}

const versionPattern = /^\d+\.\d+\.\d+$/;
const assetDigestPattern = /^[0-9a-f]{64}$/;

function readStateJson(filePath, label) {
  if (!existsSync(filePath)) {
    return {};
  }
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new Error(`Failed to read ${label} at ${filePath}: ${error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON in ${label} at ${filePath}: ${error.message}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid ${label} at ${filePath}: expected a JSON object`);
  }
  return parsed;
}

function validateVersionsState(state, source) {
  if (state === null || typeof state !== 'object' || Array.isArray(state)) {
    throw new Error(`Invalid versions.json state at ${source}: expected a JSON object`);
  }
  const knownNames = new Set(packages.map((pkg) => pkg.name));
  const normalized = {};
  for (const name of Object.keys(state)) {
    if (!knownNames.has(name)) {
      throw new Error(`Invalid package ${name} in versions.json at ${source}`);
    }
    const entry = state[name];
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(
        `Invalid entry for package ${name} in versions.json at ${source}: expected a JSON object`,
      );
    }
    if (typeof entry.version !== 'string' || !versionPattern.test(entry.version)) {
      throw new Error(
        `Invalid version for package ${name} in versions.json at ${source}: ${String(entry.version)}`,
      );
    }
    if (!Number.isInteger(entry.revision) || entry.revision < 1) {
      throw new Error(
        `Invalid revision for package ${name} in versions.json at ${source}: ${String(entry.revision)}`,
      );
    }
    normalized[name] = { version: entry.version, revision: entry.revision };
  }
  return normalized;
}

export function readVersionsState(root) {
  const filePath = join(root, 'versions.json');
  const parsed = readStateJson(filePath, 'versions.json');
  return validateVersionsState(parsed, filePath);
}

export function writeVersionsState(root, state) {
  const filePath = join(root, 'versions.json');
  const normalized = validateVersionsState(state, filePath);
  const sorted = {};
  for (const name of Object.keys(normalized).sort()) {
    sorted[name] = normalized[name];
  }
  writeFileSync(filePath, `${JSON.stringify(sorted, null, 2)}\n`);
}

function validateAssetsState(state, source) {
  if (state === null || typeof state !== 'object' || Array.isArray(state)) {
    throw new Error(`Invalid assets.json state at ${source}: expected a JSON object`);
  }
  const normalized = {};
  for (const name of Object.keys(state)) {
    const isOwnAsset = packages.some((pkg) => parseOwnAssetName(name, pkg) !== null);
    if (!isOwnAsset) {
      throw new Error(
        `Invalid asset ${name} in assets.json at ${source}: not a manifest package asset`,
      );
    }
    const digest = state[name];
    if (typeof digest !== 'string' || !assetDigestPattern.test(digest)) {
      throw new Error(
        `Invalid digest for asset ${name} in assets.json at ${source}: ${String(digest)}`,
      );
    }
    normalized[name] = digest;
  }
  return normalized;
}

export function readAssetsState(root) {
  const filePath = join(root, 'assets.json');
  const parsed = readStateJson(filePath, 'assets.json');
  return validateAssetsState(parsed, filePath);
}

export function writeAssetsState(root, state) {
  const filePath = join(root, 'assets.json');
  const normalized = validateAssetsState(state, filePath);
  const sorted = {};
  for (const name of Object.keys(normalized).sort()) {
    sorted[name] = normalized[name];
  }
  writeFileSync(filePath, `${JSON.stringify(sorted, null, 2)}\n`);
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

export function writeResultFile(resultPath, result) {
  mkdirSync(dirname(resultPath), { recursive: true });
  writeFileSync(resultPath, `${JSON.stringify(sortJsonKeys(result), null, 2)}\n`);
}

export async function fetchLatestRelease(pkg, fetchImpl = fetch, token) {
  const url = `${apiBase}/repos/${pkg.upstreamRepo}/releases/latest`;
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: requestHeaders(token),
  });
  if (!response.ok) {
    throw await responseError(`GitHub latest release request failed: GET ${url}`, response);
  }
  return response.json();
}

export async function downloadUpstream(url, destPath, fetchImpl = fetch, token) {
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: requestHeaders(token),
  });
  if (!response.ok) {
    throw await responseError(`Upstream download failed: GET ${url}`, response);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  mkdirSync(dirname(destPath), { recursive: true });
  writeFileSync(destPath, bytes);
}

export async function verifySha256(filePath, digest) {
  validateDigest(digest);
  const expected = digest.slice('sha256:'.length);
  const actual = createHash('sha256').update(readFileSync(filePath)).digest('hex');
  if (actual !== expected) {
    throw new Error(
      `SHA-256 mismatch for ${filePath}: expected ${digest}, got sha256:${actual}`,
    );
  }
  return actual;
}

export function extractTarball(archivePath, destDir) {
  mkdirSync(destDir, { recursive: true });
  const result = spawnSync('tar', ['-xzf', archivePath, '-C', destDir], {
    encoding: 'utf8',
    env: process.env,
  });
  if (result.error) {
    throw new Error(`tar extraction failed for ${archivePath}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
    throw new Error(
      `tar extraction failed for ${archivePath}: exit ${result.status}: ${output.slice(-2000)}`,
    );
  }
}

export function resolveExtracted(destDir, binaryName) {
  let entries;
  try {
    entries = readdirSync(destDir, { withFileTypes: true });
  } catch (error) {
    throw new Error(
      `invalid extraction directory ${destDir}: expected one top-level directory: ${error.message}`,
    );
  }
  const directories = entries.filter((entry) => entry.isDirectory());
  if (directories.length !== 1) {
    const names = entries.map((entry) => entry.name).join(', ') || '(none)';
    throw new Error(
      `invalid extraction directory ${destDir}: expected one top-level directory, found ${directories.length}: ${names}`,
    );
  }
  const topDir = join(destDir, directories[0].name);
  const binaryPath = join(topDir, binaryName);
  const signaturePath = join(topDir, `${binaryName}.sig`);
  const licensePath = join(topDir, 'LICENSE');
  if (!existsSync(binaryPath)) {
    throw new Error(`missing binary ${binaryPath}`);
  }
  if (!existsSync(signaturePath)) {
    throw new Error(`missing signature ${signaturePath}`);
  }
  if (!existsSync(licensePath)) {
    throw new Error(`missing LICENSE ${licensePath}`);
  }
  return { binaryPath, signaturePath, licensePath };
}

export function verifyUpstreamSignature({ binaryPath, signaturePath, keyPath, fingerprint }) {
  const gnupgHome = mkdtempSync(join(tmpdir(), 'trusttunnel-upstream-gnupg-'));
  chmodSync(gnupgHome, 0o700);
  const env = { ...process.env, GNUPGHOME: gnupgHome };
  try {
    const imported = spawnSync('gpg', ['--batch', '--import', keyPath], {
      encoding: 'utf8',
      env,
    });
    if (imported.error || imported.status !== 0) {
      const output = `${imported.stdout ?? ''}${imported.stderr ?? ''}`.trim();
      const detail = imported.error
        ? imported.error.message
        : `exit ${imported.status}: ${output.slice(-2000)}`;
      throw new Error(`gpg key import failed for ${keyPath}: ${detail}`);
    }

    const verified = spawnSync(
      'gpg',
      ['--batch', '--status-fd', '1', '--verify', signaturePath, binaryPath],
      { encoding: 'utf8', env },
    );
    const stdout = verified.stdout ?? '';
    const stderr = verified.stderr ?? '';
    const output = `${stdout}${stderr}`.trim();
    const validLine = stdout
      .split(/\r?\n/)
      .find((line) => line.startsWith('[GNUPG:] VALIDSIG'));
    if (verified.error || verified.status !== 0 || !validLine) {
      const detail = verified.error
        ? verified.error.message
        : `exit ${verified.status}: ${output.slice(-2000)}`;
      throw new Error(`Upstream signature verification failed for ${binaryPath}: ${detail}`);
    }

    const tokens = validLine.trim().split(/\s+/).slice(2);
    const fingerprintTokens = tokens
      .filter((token) => /^[0-9A-Fa-f]{16,}$/.test(token))
      .map((token) => token.toUpperCase());
    const expected = String(fingerprint).toUpperCase();
    const found =
      fingerprintTokens.length > 0 ? fingerprintTokens[fingerprintTokens.length - 1] : '(none)';
    if (!fingerprintTokens.includes(expected)) {
      throw new Error(
        `Upstream signature fingerprint mismatch for ${binaryPath}: expected ${expected}, found ${found}`,
      );
    }
  } finally {
    spawnSync('gpgconf', ['--kill', 'all'], { env: { ...process.env, GNUPGHOME: gnupgHome } });
    rmSync(gnupgHome, { recursive: true, force: true });
  }
}

function combinedOutput(result) {
  return `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
}

function createSigner(privateKey) {
  if (typeof privateKey !== 'string' || privateKey.trim() === '') {
    throw new Error('RPM_REPO_GPG_PRIVATE_KEY is empty or missing');
  }
  const gnupgHome = mkdtempSync(join(tmpdir(), 'trusttunnel-rpm-signer-'));
  chmodSync(gnupgHome, 0o700);
  const env = { ...process.env, GNUPGHOME: gnupgHome };
  const cleanup = () => {
    spawnSync('gpgconf', ['--kill', 'all'], { env });
    rmSync(gnupgHome, { recursive: true, force: true });
  };
  try {
    const keyFile = join(gnupgHome, 'private.asc');
    writeFileSync(keyFile, privateKey, { mode: 0o600 });
    chmodSync(keyFile, 0o600);

    const imported = spawnSync('gpg', ['--batch', '--import', keyFile], {
      encoding: 'utf8',
      env,
    });
    if (imported.error || imported.status !== 0) {
      const detail = imported.error
        ? imported.error.message
        : `exit ${imported.status}: ${combinedOutput(imported).slice(-2000)}`;
      throw new Error(`RPM_REPO_GPG_PRIVATE_KEY import failed: ${detail}`);
    }

    const listed = spawnSync(
      'gpg',
      ['--batch', '--with-colons', '--list-secret-keys'],
      { encoding: 'utf8', env },
    );
    if (listed.error) {
      throw new Error(
        `RPM_REPO_GPG_PRIVATE_KEY key listing failed: ${listed.error.message}`,
      );
    }
    if (listed.status !== 0) {
      throw new Error(
        `RPM_REPO_GPG_PRIVATE_KEY contains no secret key: exit ${
          listed.status
        }: ${combinedOutput(listed).slice(-2000)}`,
      );
    }
    const fingerprintLine = (listed.stdout ?? '')
      .split(/\r?\n/)
      .find((line) => line.startsWith('fpr:'));
    const fingerprint = fingerprintLine?.split(':')[9]?.toUpperCase();
    if (!fingerprint) {
      throw new Error('RPM_REPO_GPG_PRIVATE_KEY contains no secret key');
    }

    const exported = spawnSync(
      'gpg',
      ['--batch', '--export', '--armor', fingerprint],
      { encoding: 'utf8', env },
    );
    if (exported.error || exported.status !== 0) {
      const detail = exported.error
        ? exported.error.message
        : `exit ${exported.status}: ${combinedOutput(exported).slice(-2000)}`;
      throw new Error(
        `RPM_REPO_GPG_PRIVATE_KEY public key export failed: ${detail}`,
      );
    }
    const publicKeyPath = join(gnupgHome, 'public.asc');
    writeFileSync(publicKeyPath, exported.stdout ?? '');
    return {
      signer: { keyId: fingerprint, gnupgHome },
      publicKeyPath,
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

export async function buildLocal({
  root,
  packageName,
  outputDir,
  workDir,
  fetchImpl = fetch,
  token,
  verifySignature = verifyUpstreamSignature,
  signer = null,
  publicKeyPath = null,
  warn = console.warn,
}) {
  const results = [];
  const errors = [];
  const selected = packageName
    ? packages.filter((pkg) => pkg.name === packageName)
    : packages;
  mkdirSync(outputDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const upstreamKeyPath = join(root, 'pgp', 'upstream-release.asc');
  const gpgEnv = signer?.gnupgHome
    ? { ...process.env, GNUPGHOME: signer.gnupgHome }
    : process.env;

  for (const pkg of selected) {
    try {
      const release = await fetchLatestRelease(pkg, fetchImpl, token);
      const version = parseUpstreamTag(release?.tag_name);
      const usable = [];
      for (const arch of Object.keys(pkg.arches)) {
        const asset = selectAsset(release, pkg, arch);
        if (!asset) {
          warn(
            `Missing upstream asset for package ${pkg.name} architecture ${arch}; skipping architecture`,
          );
          continue;
        }
        usable.push({ arch, asset });
      }
      if (usable.length === 0) {
        throw new Error(`No usable architectures remain for package ${pkg.name}`);
      }
      const packageWorkDir = mkdtempSync(join(workDir, `${pkg.name}-`));
      const rpms = [];
      for (const { arch, asset } of usable) {
        try {
          const digest = validateDigest(asset.digest);
          const archivePath = join(packageWorkDir, `${arch}.tar.gz`);
          await downloadUpstream(
            asset.browser_download_url,
            archivePath,
            fetchImpl,
            token,
          );
          await verifySha256(archivePath, digest);
          const extractDir = join(packageWorkDir, `${arch}-extract`);
          extractTarball(archivePath, extractDir);
          const { binaryPath, signaturePath, licensePath } = resolveExtracted(
            extractDir,
            pkg.binary,
          );
          await verifySignature({
            binaryPath,
            signaturePath,
            keyPath: upstreamKeyPath,
            fingerprint: pkg.upstreamFingerprint,
          });
          const rpmBuildDir = mkdtempSync(
            join(packageWorkDir, `${arch}-build-`),
          );
          const builtPath = buildRpm({
            pkg,
            version,
            release: pkg.revision,
            arch,
            binaryPath,
            licensePath,
            rootDir: join(root, 'packaging', pkg.name, 'root'),
            workDir: rpmBuildDir,
          });
          inspectRpm(builtPath);
          if (signer) {
            if (!publicKeyPath) {
              throw new Error(
                'public key path is required when signing packages',
              );
            }
            signRpm(builtPath, signer.keyId, gpgEnv);
            verifyRpmSignature(builtPath, publicKeyPath);
          }
          const assetName = rpmFileName(pkg, version, pkg.revision, arch);
          const rpmPath = join(outputDir, assetName);
          copyFileSync(builtPath, rpmPath);
          const digestHex = createHash('sha256')
            .update(readFileSync(rpmPath))
            .digest('hex');
          rpms.push({ arch, assetName, rpmPath, digest: digestHex });
        } catch (error) {
          const message = error?.message ?? String(error);
          if (message.startsWith(`${pkg.name} ${arch}`)) {
            throw error;
          }
          throw new Error(`${pkg.name} ${arch}: ${message}`);
        }
      }
      results.push({
        name: pkg.name,
        version,
        revision: pkg.revision,
        rpms,
      });
    } catch (error) {
      const message = error?.message ?? String(error);
      if (message.startsWith(`${pkg.name} `) || message.startsWith(`${pkg.name}:`)) {
        errors.push(message);
      } else {
        errors.push(`${pkg.name}: ${message}`);
      }
    }
  }

  return { results, errors };
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const {
    fetchImpl = fetch,
    verifySignature = verifyUpstreamSignature,
    privateKey = process.env.RPM_REPO_GPG_PRIVATE_KEY,
    token = process.env.GITHUB_TOKEN,
    cwd = process.cwd(),
    stdout = process.stdout,
    stderr = process.stderr,
    makeTempDir = (parent, prefix) => {
      mkdirSync(parent, { recursive: true });
      return mkdtempSync(join(parent, prefix));
    },
    assembleSiteImpl = assembleSite,
    verifySiteImpl = verifySite,
  } = deps;

  let workDir = null;
  let outputDir = null;
  let temporarySiteDir = null;
  let signerInfo = null;
  try {
    const args = parseArgs(argv, cwd);
    if (args.siteDir) {
      rmSync(args.siteDir, { recursive: true, force: true });
    }
    if (args.sign) {
      signerInfo = createSigner(privateKey);
    }
    workDir = makeTempDir(tmpdir(), 'trusttunnel-rpm-work-');
    outputDir = makeTempDir(tmpdir(), 'trusttunnel-rpm-output-');
    const { results, errors } = await buildLocal({
      root: args.root,
      packageName: args.packageName,
      outputDir,
      workDir,
      fetchImpl,
      token,
      verifySignature,
      signer: signerInfo?.signer ?? null,
      publicKeyPath: signerInfo?.publicKeyPath ?? null,
    });
    for (const result of results) {
      for (const rpm of result.rpms) {
        stdout.write(`${rpm.rpmPath}\n`);
      }
    }
    if (errors.length > 0) {
      for (const error of errors) {
        stderr.write(`${error}\n`);
      }
      return 1;
    }
    if (args.siteDir) {
      const resolvedSiteDir = resolve(args.siteDir);
      temporarySiteDir = makeTempDir(
        dirname(resolvedSiteDir),
        `.${basename(resolvedSiteDir)}-verify-`,
      );
      const rpms = results.flatMap((result) =>
        result.rpms.map((rpm) => rpm.rpmPath),
      );
      const expectedDigests = {};
      for (const result of results) {
        for (const rpm of result.rpms) {
          expectedDigests[rpm.assetName] = rpm.digest;
        }
      }
      const archs = [
        ...new Set(packages.flatMap((pkg) => Object.keys(pkg.arches))),
      ];
      const versions = {};
      for (const result of results) {
        versions[result.name] = [`${result.version}-${result.revision}`];
      }
      const siteSigner = args.sign
        ? {
            keyId: signerInfo.signer.keyId,
            gnupgHome: signerInfo.signer.gnupgHome,
            signRpms: false,
          }
        : null;
      assembleSiteImpl({
        rpms,
        expectedDigests,
        siteDir: temporarySiteDir,
        archs,
        keyPath,
        templatePath: join(args.root, 'templates', 'index.html'),
        signer: siteSigner,
        pagesUrl,
        versions,
      });
      verifySiteImpl(
        temporarySiteDir,
        args.sign ? join(temporarySiteDir, keyPath) : null,
      );
      renameSync(temporarySiteDir, resolvedSiteDir);
      temporarySiteDir = null;
      stdout.write(`${resolvedSiteDir}\n`);
    }
    return 0;
  } catch (error) {
    stderr.write(`${error?.message ?? String(error)}\n`);
    return 1;
  } finally {
    if (workDir) {
      rmSync(workDir, { recursive: true, force: true });
    }
    if (outputDir) {
      rmSync(outputDir, { recursive: true, force: true });
    }
    if (temporarySiteDir) {
      rmSync(temporarySiteDir, { recursive: true, force: true });
    }
    if (signerInfo) {
      signerInfo.cleanup();
    }
  }
}

const directScriptPath = process.argv[1] ? resolve(process.argv[1]) : '';
if (directScriptPath && directScriptPath === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`${error?.message ?? String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
