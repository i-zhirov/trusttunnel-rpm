import { spawnSync } from 'node:child_process';
import {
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
import { packages, parseOwnAssetName, rpmFileName } from './packages.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

function checkError(pkg, arch, check, detail) {
  return new Error(`${pkg.name} ${arch} ${check}: ${detail}`);
}

function identifyRpmFile(rpmPath) {
  const name = basename(rpmPath);
  for (const pkg of packages) {
    const parsed = parseOwnAssetName(name, pkg);
    if (parsed) {
      return { pkg, arch: parsed.arch };
    }
  }
  const match = /^(.+?)-\d+\.\d+\.\d+-\d+\.([^.]+)\.rpm$/.exec(name);
  if (match) {
    return { pkg: { name: match[1] }, arch: match[2] };
  }
  return { pkg: { name }, arch: 'unknown' };
}

function spawnTool(command, args, env = process.env) {
  const result = spawnSync(command, args, { encoding: 'utf8', env });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  return { result, output };
}

function throwToolError(rpmPath, check, detail) {
  const { pkg, arch } = identifyRpmFile(rpmPath);
  throw checkError(pkg, arch, check, `${rpmPath}: ${detail}`);
}

const expectedPackager = 'TrustTunnel <devteam@adguard.com>';

const expectedGroup = 'Unspecified';

const expectedFiles = {
  trusttunnel: [
    {
      path: '/usr/bin/trusttunnel_endpoint',
      mode: 0o755,
      user: 'root',
      group: 'root',
      config: false,
      dir: false,
    },
    {
      path: '/usr/lib/systemd/system/trusttunnel.service',
      mode: 0o644,
      user: 'root',
      group: 'root',
      config: false,
      dir: false,
    },
    {
      path: '/etc/trusttunnel',
      mode: 0o755,
      user: 'root',
      group: 'root',
      config: false,
      dir: true,
    },
    {
      path: '/etc/trusttunnel/vpn.toml',
      mode: 0o640,
      user: 'root',
      group: 'trusttunnel',
      config: true,
      dir: false,
    },
    {
      path: '/etc/trusttunnel/hosts.toml',
      mode: 0o640,
      user: 'root',
      group: 'trusttunnel',
      config: true,
      dir: false,
    },
    {
      path: '/usr/share/licenses/trusttunnel/LICENSE',
      mode: 0o644,
      user: 'root',
      group: 'root',
      config: false,
      dir: false,
    },
    {
      path: '/usr/share/doc/trusttunnel/README.md',
      mode: 0o644,
      user: 'root',
      group: 'root',
      config: false,
      dir: false,
    },
  ],
  'trusttunnel-client': [
    {
      path: '/usr/bin/trusttunnel_client',
      mode: 0o755,
      user: 'root',
      group: 'root',
      config: false,
      dir: false,
    },
    {
      path: '/usr/lib/systemd/system/trusttunnel-client.service',
      mode: 0o644,
      user: 'root',
      group: 'root',
      config: false,
      dir: false,
    },
    {
      path: '/etc/trusttunnel',
      mode: 0o755,
      user: 'root',
      group: 'root',
      config: false,
      dir: true,
    },
    {
      path: '/etc/trusttunnel/client.toml',
      mode: 0o600,
      user: 'root',
      group: 'root',
      config: true,
      dir: false,
    },
    {
      path: '/usr/share/licenses/trusttunnel-client/LICENSE',
      mode: 0o644,
      user: 'root',
      group: 'root',
      config: false,
      dir: false,
    },
    {
      path: '/usr/share/doc/trusttunnel-client/README.md',
      mode: 0o644,
      user: 'root',
      group: 'root',
      config: false,
      dir: false,
    },
  ],
};

function normalizeScalar(value) {
  if (value === undefined || value === null || value === '(none)') {
    return '';
  }
  return value;
}

function normalizeScriptlet(value) {
  return normalizeScalar(value)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/^\n+|\n+$/g, '');
}

function templateScriptlets(pkg) {
  const template = readFileSync(join(root, pkg.spec), 'utf8');
  const sections = { pre: '', post: '', preun: '', postun: '' };
  const scriptletSection = /^%(pre|post|preun|postun)\s*$/;
  const anySection = /^%[a-z]+\s*$/;
  let current = null;
  for (const line of template.split(/\r?\n/)) {
    const match = scriptletSection.exec(line);
    if (match) {
      current = match[1];
      sections[current] = [];
      continue;
    }
    if (anySection.test(line)) {
      current = null;
      continue;
    }
    if (current !== null) {
      sections[current].push(line);
    }
  }
  for (const key of Object.keys(sections)) {
    sections[key] = Array.isArray(sections[key]) ? sections[key].join('\n') : '';
  }
  return sections;
}

function manifestDependencies(pkg, fail) {
  const expected = { normal: [], pre: [], recommends: [] };
  const lines = [...(pkg.requires ?? []), ...(pkg.recommends ?? [])];
  for (const rawLine of lines) {
    const match = /^(Requires(?:\(pre\))?|Recommends):\s*(.+)$/.exec(rawLine.trim());
    if (!match) {
      fail('requires', `invalid dependency line: ${rawLine}`);
    }
    const names = match[2]
      .split(',')
      .map((name) => name.trim())
      .filter((name) => name.length > 0);
    if (match[1] === 'Requires(pre)') {
      expected.pre.push(...names);
    } else if (match[1] === 'Requires') {
      expected.normal.push(...names);
    } else {
      expected.recommends.push(...names);
    }
  }
  return expected;
}

function formatDependencies(normal, pre) {
  const parts = [];
  if (normal.length > 0) {
    parts.push(`Requires: ${normal.join(', ')}`);
  }
  if (pre.length > 0) {
    parts.push(`Requires(pre): ${pre.join(', ')}`);
  }
  return parts.length > 0 ? parts.join('; ') : '(none)';
}

function sameNames(left, right) {
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return (
    sortedLeft.length === sortedRight.length &&
    sortedLeft.every((value, index) => value === sortedRight[index])
  );
}

export function renderSpec(pkg, version, release) {
  const template = readFileSync(join(root, pkg.spec), 'utf8');
  return template
    .replaceAll('@VERSION@', version)
    .replaceAll('@RELEASE@', String(release));
}

export function buildRpm({
  pkg,
  version,
  release,
  arch,
  binaryPath,
  licensePath,
  rootDir,
  workDir,
}) {
  for (const directory of ['BUILD', 'BUILDROOT', 'RPMS', 'SOURCES', 'SPECS', 'SRPMS']) {
    mkdirSync(join(workDir, directory), { recursive: true });
  }

  const sourcesDir = join(workDir, 'SOURCES');
  const specPath = join(workDir, 'SPECS', `${pkg.name}.spec`);

  try {
    if (!existsSync(binaryPath)) {
      throw new Error(`missing binary ${binaryPath}`);
    }
    if (!existsSync(licensePath)) {
      throw new Error(`missing license ${licensePath}`);
    }
    if (!existsSync(rootDir)) {
      throw new Error(`missing root directory ${rootDir}`);
    }
    cpSync(binaryPath, join(sourcesDir, pkg.binary));
    cpSync(licensePath, join(sourcesDir, 'LICENSE'));
    cpSync(rootDir, join(sourcesDir, 'root'), { recursive: true });
    writeFileSync(specPath, renderSpec(pkg, version, release));
  } catch (error) {
    throw checkError(pkg, arch, 'stage', error.message);
  }

  const result = spawnSync(
    'rpmbuild',
    ['-bb', '--nodeps', '--target', arch, '--define', `_topdir ${workDir}`, specPath],
    { encoding: 'utf8', env: process.env },
  );
  if (result.error) {
    throw checkError(pkg, arch, 'rpmbuild', result.error.message);
  }
  if (result.status !== 0) {
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
    throw checkError(
      pkg,
      arch,
      'rpmbuild',
      `exit ${result.status}: ${output.slice(-2000)}`,
    );
  }

  const packagePath = join(
    workDir,
    'RPMS',
    arch,
    rpmFileName(pkg, version, release, arch),
  );
  if (!existsSync(packagePath)) {
    throw checkError(pkg, arch, 'output', `missing package ${packagePath}`);
  }
  return packagePath;
}

export function signRpm(rpmPath, keyId, env = process.env) {
  const { result, output } = spawnTool(
    'rpmsign',
    ['--addsign', '--define', `_gpg_name ${keyId}`, rpmPath],
    env,
  );
  if (result.error) {
    throwToolError(rpmPath, 'rpmsign', result.error.message);
  }
  if (result.status !== 0) {
    throwToolError(rpmPath, 'rpmsign', `exit ${result.status}: ${output.slice(-2000)}`);
  }
}

function runRpmSignatureCommand(rpmPath, args) {
  const { result, output } = spawnTool('rpm', args);
  if (result.error) {
    throwToolError(rpmPath, 'signature', result.error.message);
  }
  if (result.status !== 0) {
    throwToolError(rpmPath, 'signature', `exit ${result.status}: ${output.slice(-2000)}`);
  }
  return output;
}

export function verifyRpmSignature(rpmPath, publicKeyPath) {
  const dbDir = mkdtempSync(join(tmpdir(), 'trusttunnel-rpm-db-'));
  try {
    runRpmSignatureCommand(rpmPath, ['--dbpath', dbDir, '--initdb']);
    runRpmSignatureCommand(rpmPath, ['--dbpath', dbDir, '--import', publicKeyPath]);
    const output = runRpmSignatureCommand(rpmPath, [
      '--dbpath',
      dbDir,
      '--define',
      '_pkgverify_level signature',
      '--checksig',
      rpmPath,
    ]);
    if (/NOT OK|BAD|NOKEY/.test(output) || !output.includes('signatures OK')) {
      throwToolError(rpmPath, 'signature', output.slice(-2000));
    }
  } finally {
    rmSync(dbDir, { recursive: true, force: true });
  }
}

export function inspectRpm(rpmPath) {
  const context = { name: null, arch: null };

  const fail = (check, detail) => {
    const pkgName = context.name || basename(rpmPath);
    const arch = context.arch || 'unknown';
    throw new Error(`${pkgName} ${arch} ${check}: ${detail}`);
  };

  const query = (format, check) => {
    const result = spawnSync('rpm', ['-qp', '--queryformat', format, rpmPath], {
      encoding: 'utf8',
      env: process.env,
    });
    if (result.error) {
      fail(check, result.error.message);
    }
    if (result.status !== 0) {
      const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
      fail(check, `exit ${result.status}: ${output.slice(-2000)}`);
    }
    return result.stdout ?? '';
  };

  const scalarFormat = [
    '%{NAME}',
    '%{VERSION}',
    '%{RELEASE}',
    '%{ARCH}',
    '%{LICENSE}',
    '%{SUMMARY}',
    '%{URL}',
    '%{PACKAGER}',
    '%{GROUP}',
    '%{PAYLOADCOMPRESSOR}',
  ].join('\t');
  const scalarOutput = query(scalarFormat, 'name');
  const scalarFields = scalarOutput
    .replace(/\n$/, '')
    .split('\t')
    .map(normalizeScalar);
  const [
    name,
    version,
    release,
    arch,
    license,
    summary,
    url,
    packager,
    group,
    compressor,
  ] = scalarFields;

  context.name = name || null;
  context.arch = arch || null;

  const pkg = packages.find((candidate) => candidate.name === name);
  if (!pkg) {
    fail('name', `unknown package ${name || '(none)'}`);
  }
  context.name = pkg.name;

  const fileName = basename(rpmPath);
  const parsed = parseOwnAssetName(fileName, pkg);
  if (!parsed) {
    fail('name', `file name ${fileName} does not match package ${pkg.name}`);
  }

  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    fail('version', `invalid version ${version}`);
  }
  if (version !== parsed.version) {
    fail('version', `expected version ${parsed.version}, got ${version}`);
  }

  if (!/^\d+$/.test(release)) {
    fail('release', `invalid release ${release}`);
  }
  if (Number(release) < 1) {
    fail('release', `release must be at least 1, got ${release}`);
  }
  if (Number(release) !== parsed.revision) {
    fail('release', `expected release ${parsed.revision}, got ${release}`);
  }

  if (arch !== parsed.arch) {
    fail('arch', `expected arch ${parsed.arch}, got ${arch}`);
  }
  if (!Object.prototype.hasOwnProperty.call(pkg.arches, arch)) {
    fail('arch', `unsupported arch ${arch}`);
  }

  if (license !== pkg.license) {
    fail('license', `expected ${pkg.license}, got ${license || '(none)'}`);
  }
  if (summary !== pkg.summary) {
    fail('summary', `expected ${pkg.summary}, got ${summary || '(none)'}`);
  }
  if (url !== pkg.homepage) {
    fail('url', `expected ${pkg.homepage}, got ${url || '(none)'}`);
  }
  if (packager !== expectedPackager) {
    fail('packager', `expected ${expectedPackager}, got ${packager || '(none)'}`);
  }
  if (group !== expectedGroup) {
    fail('group', `expected ${expectedGroup}, got ${group || '(none)'}`);
  }

  const expectedDeps = manifestDependencies(pkg, fail);
  const requireLines = query(
    '[%{REQUIREFLAGS}\t%{REQUIRENAME}\n]',
    'requires',
  )
    .split('\n')
    .filter((line) => line.length > 0);
  const actualRequires = { normal: [], pre: [] };
  for (const line of requireLines) {
    const [flagsText, ...nameParts] = line.split('\t');
    const flags = Number(flagsText);
    const dependencyName = normalizeScalar(nameParts.join('\t'));
    if ((flags & 256) !== 0) {
      continue;
    }
    if (dependencyName.startsWith('rpmlib(') || dependencyName === '') {
      continue;
    }
    if ((flags & 512) !== 0) {
      actualRequires.pre.push(dependencyName);
    } else {
      actualRequires.normal.push(dependencyName);
    }
  }
  if (
    !sameNames(actualRequires.normal, expectedDeps.normal) ||
    !sameNames(actualRequires.pre, expectedDeps.pre)
  ) {
    fail(
      'requires',
      `expected ${formatDependencies(
        expectedDeps.normal,
        expectedDeps.pre,
      )}, got ${formatDependencies(actualRequires.normal, actualRequires.pre)}`,
    );
  }

  const recommendLines = query('[%{RECOMMENDNAME}\n]', 'recommends')
    .split('\n')
    .map((line) => normalizeScalar(line.trim()))
    .filter((line) => line.length > 0);
  if (!sameNames(recommendLines, expectedDeps.recommends)) {
    fail(
      'recommends',
      `expected ${
        expectedDeps.recommends.join(', ') || '(none)'
      }, got ${recommendLines.join(', ') || '(none)'}`,
    );
  }

  const expected = expectedFiles[pkg.name];
  if (!expected) {
    fail('files', `no expected file list for ${pkg.name}`);
  }
  const fileLines = query(
    '[%{FILENAMES}\t%{FILEMODES:octal}\t%{FILEUSERNAME}\t%{FILEGROUPNAME}\t%{FILEFLAGS}\n]',
    'files',
  )
    .split('\n')
    .filter((line) => line.length > 0);
  const records = fileLines.map((line) => {
    const [path, mode, user, groupName, flags] = line.split('\t');
    return { path, mode, user, groupName, flags: Number(flags) };
  });
  const actualByPath = new Map(records.map((record) => [record.path, record]));
  const expectedPaths = new Set(expected.map((record) => record.path));
  if (records.length !== expected.length) {
    fail('files', `expected ${expected.length} files, got ${records.length}`);
  }
  for (const record of records) {
    if (!expectedPaths.has(record.path)) {
      fail('files', `unexpected file ${record.path}`);
    }
  }
  for (const record of expected) {
    if (!actualByPath.has(record.path)) {
      fail('files', `missing file ${record.path}`);
    }
  }

  for (const record of expected) {
    const actual = actualByPath.get(record.path);
    const actualMode = Number.parseInt(actual.mode, 8);
    const expectedMode = (record.dir ? 0o40000 : 0o100000) | record.mode;
    if (actualMode !== expectedMode) {
      fail(
        'modes',
        `${record.path}: expected mode ${expectedMode.toString(
          8,
        )}, got ${actual.mode}`,
      );
    }
    if (actual.user !== record.user || actual.groupName !== record.group) {
      fail(
        'modes',
        `${record.path}: expected owner ${record.user}:${record.group}, got ${actual.user}:${actual.groupName}`,
      );
    }
  }

  for (const record of expected) {
    const actual = actualByPath.get(record.path);
    const hasConfig = (actual.flags & 1) !== 0;
    const hasNoreplace = (actual.flags & 16) !== 0;
    if (record.config) {
      if (!hasConfig || !hasNoreplace) {
        fail(
          'config',
          `${record.path}: expected %config(noreplace), got flags ${actual.flags}`,
        );
      }
    } else if (hasConfig || hasNoreplace) {
      fail(
        'config',
        `${record.path}: unexpected config flags ${actual.flags}`,
      );
    }
  }

  const expectedScriptlets = templateScriptlets(pkg);
  for (const [key, tag] of [
    ['pre', 'PREIN'],
    ['post', 'POSTIN'],
    ['preun', 'PREUN'],
    ['postun', 'POSTUN'],
  ]) {
    const actual = normalizeScriptlet(query(`%{${tag}}`, 'scriptlets'));
    const expectedBody = normalizeScriptlet(expectedScriptlets[key] ?? '');
    if (actual !== expectedBody) {
      fail(
        'scriptlets',
        `${tag} mismatch: expected ${JSON.stringify(
          expectedBody,
        )}, got ${JSON.stringify(actual)}`,
      );
    }
  }

  if (compressor !== 'xz') {
    fail('compressor', `expected xz, got ${compressor || '(none)'}`);
  }

  let format = null;
  const formatResult = spawnSync(
    'rpm',
    ['-qp', '--queryformat', '%{RPMFORMAT}', rpmPath],
    { encoding: 'utf8', env: process.env },
  );
  if (!formatResult.error && formatResult.status === 0) {
    const formatValue = normalizeScalar(formatResult.stdout ?? '').trim();
    if (formatValue !== '') {
      if (formatValue !== '4') {
        fail('format', `expected 4, got ${formatValue}`);
      }
      format = Number(formatValue);
    }
  }

  return {
    name,
    version,
    release: Number(release),
    arch,
    format,
  };
}
