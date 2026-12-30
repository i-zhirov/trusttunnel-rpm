import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { repoSlug } from './config.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

function read(path) {
  return readFileSync(join(root, path), 'utf8');
}

function indentation(line) {
  return line.match(/^\s*/)[0].length;
}

function topLevelBlock(text, key) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => new RegExp(`^${key}:`).test(line));
  assert.notEqual(start, -1, `missing top-level ${key} block`);
  const block = [lines[start]];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].trim() !== '' && indentation(lines[i]) === 0) break;
    block.push(lines[i]);
  }
  return block.join('\n');
}

function stepBlock(text, { name, id }) {
  const lines = text.split(/\r?\n/);
  let anchor = -1;
  if (id) {
    anchor = lines.findIndex((line) =>
      new RegExp(`^\\s*id:\\s*${id}\\s*$`).test(line),
    );
    assert.notEqual(anchor, -1, `missing step with id ${id}`);
  } else {
    anchor = lines.findIndex((line) =>
      new RegExp(`^\\s*-\\s+name:\\s*${name}\\s*$`).test(line),
    );
    assert.notEqual(anchor, -1, `missing step named ${name}`);
  }
  let start = anchor;
  while (start >= 0 && !/^\s*-\s+/.test(lines[start])) start -= 1;
  assert.ok(start >= 0, `step ${id ?? name} is not in a step list`);
  const dashIndent = indentation(lines[start]);
  const block = [];
  for (let i = start; i < lines.length; i += 1) {
    if (i > start && lines[i].trim() !== '' && indentation(lines[i]) <= dashIndent) {
      break;
    }
    block.push(lines[i]);
  }
  return block.join('\n');
}

function shellFunction(text, name) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) =>
    new RegExp(`^${name}\\(\\)\\s*\\{`).test(line),
  );
  assert.notEqual(start, -1, `missing function ${name}`);
  const end = lines.indexOf('}', start);
  assert.notEqual(end, -1, `missing end of function ${name}`);
  return lines.slice(start, end + 1).join('\n');
}

function usesEntries(text) {
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:-\s+)?uses:\s*(\S+)\s*$/);
    if (match) entries.push(match[1]);
  }
  return entries;
}

function instructions(text) {
  const result = [];
  let continuation = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const continues = line.endsWith('\\');
    const piece = continues ? line.slice(0, -1).trim() : line;
    if (continuation !== null) {
      continuation += ` ${piece}`;
      if (!continues) {
        result.push(continuation);
        continuation = null;
      }
    } else if (continues) {
      continuation = piece;
    } else {
      result.push(line);
    }
  }
  if (continuation !== null) {
    result.push(continuation);
  }
  return result;
}

test('test_image_definition', () => {
  const dockerfile = read('Dockerfile');
  const allInstructions = instructions(dockerfile);
  const fromLine = /^FROM fedora:44@sha256:[0-9a-f]{64} AS test$/;
  const fromIndex = allInstructions.findIndex((instruction) => fromLine.test(instruction));
  assert.ok(fromIndex !== -1, 'Dockerfile missing pinned fedora:44 test stage line');

  const stageInstructions = [];
  for (let i = fromIndex + 1; i < allInstructions.length; i += 1) {
    if (/^FROM\s/.test(allInstructions[i])) break;
    stageInstructions.push(allInstructions[i]);
  }

  const runInstructions = stageInstructions.filter((instruction) => /^RUN\s+/.test(instruction));
  const runTokens = runInstructions.flatMap((instruction) => instruction.split(/\s+/));
  for (const pkg of [
    'ca-certificates',
    'rpm-build',
    'rpm-sign',
    'createrepo_c',
    'gnupg2',
    'nodejs',
    'npm',
    'tar',
    'gzip',
    'cpio',
    'qemu-user-static',
  ]) {
    assert.ok(runTokens.includes(pkg), `test stage RUN missing package ${pkg}`);
  }

  const copyInstructions = stageInstructions.filter((instruction) => /^COPY\s+/.test(instruction));
  const copyTokens = copyInstructions.flatMap((instruction) => instruction.split(/\s+/));
  for (const path of [
    'package.json',
    '.gitignore',
    'LICENSE',
    'README.md',
    'DEVELOPMENT.md',
    'pgp',
    'packaging',
    'scripts',
    'templates',
    'Dockerfile',
    '.github',
  ]) {
    assert.ok(copyTokens.includes(path), `test stage COPY missing ${path}`);
  }

  assert.ok(
    runInstructions.some((instruction) => /\bnpm test\b/.test(instruction)),
    'test stage does not run npm test',
  );
});

test('test_workflow', () => {
  const yaml = read('.github/workflows/test.yml');

  const onBlock = topLevelBlock(yaml, 'on');
  assert.match(onBlock, /^\s+push:\s*$/m);
  assert.match(onBlock, /^\s+pull_request:\s*$/m);
  assert.match(onBlock, /^\s+workflow_dispatch:\s*$/m);

  const permissions = topLevelBlock(yaml, 'permissions');
  const permissionLines = permissions
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && line !== 'permissions:');
  assert.deepEqual(permissionLines, ['contents: read']);
  assert.doesNotMatch(yaml, /\bwrite\b/, 'test workflow must not request write permission');

  assert.match(yaml, /^\s+runs-on:\s*ubuntu-latest\s*$/m);
  assert.match(yaml, /^\s+timeout-minutes:\s*45\s*$/m);

  const uses = usesEntries(yaml);
  const checkout = uses.filter((entry) => entry.startsWith('actions/checkout@'));
  assert.equal(checkout.length, 1, 'expected one actions/checkout use');
  assert.match(checkout[0], /^actions\/checkout@[0-9a-f]{40}$/);

  const checkoutStep = stepBlock(yaml, { name: 'Checkout' });
  assert.match(checkoutStep, /^\s+persist-credentials:\s*false\s*$/m);
  assert.match(checkoutStep, /actions\/checkout@[0-9a-f]{40}/);

  assert.match(yaml, /bash scripts\/test-integration\.sh/);
});

test('integration_script_contract', () => {
  const script = read('scripts/test-integration.sh');

  assert.match(script, /^set -euo pipefail$/m);
  assert.match(script, /mktemp -d/);
  assert.match(script, /trap cleanup EXIT/);
  assert.match(script, /GITHUB_TOKEN/);
  assert.match(script, /if \[ -n "\$\{GITHUB_TOKEN:-\}" \]; then/);

  assert.match(script, /docker build --target test -t trusttunnel-rpm-test \./);
  assert.match(script, /docker build --target tools -t trusttunnel-rpm-tools \./);

  assert.match(script, /GNUPGHOME=/);
  assert.match(script, /rsa4096 sign/);
  assert.match(script, /--quick-generate-key/);
  assert.match(script, /gpgconf --kill all/);

  assert.ok(script.includes(':/work'), 'missing repository mount at /work');
  assert.ok(script.includes(':/out'), 'missing host temporary directory mount at /out');
  assert.ok(script.includes('--root /work --sign --site /out/site'));
  assert.ok(script.includes('RPM_REPO_GPG_PRIVATE_KEY'));
  assert.ok(script.includes('-w /work'));
  assert.ok(script.includes('HOME=/tmp'));
  assert.ok(script.includes('--user "$(id -u):$(id -g)"'));

  for (const image of [
    'almalinux:8',
    'almalinux:9',
    'almalinux:10',
    'fedora:44',
    'fedora:45',
  ]) {
    const escaped = image.replace(/[.:]/g, '\\$&');
    assert.match(
      script,
      new RegExp(`${escaped}@sha256:[0-9a-f]{64}`),
      `${image} must be pinned by digest`,
    );
  }
  assert.match(script, /run_target "\$image" "\$install_script"/);
  assert.match(script, /run_negative_target "\$image" "\$negative_script"/);

  for (const helper of ['run_target', 'run_negative_target']) {
    const body = shellFunction(script, helper);
    assert.match(body, /--platform linux\/amd64/, `${helper} must keep amd64 platform`);
    assert.match(body, /uname -m/, `${helper} must check host architecture`);
    assert.match(body, /arm64/, `${helper} must detect arm64 hosts`);
    assert.match(body, /aarch64/, `${helper} must detect aarch64 hosts`);
    assert.match(
      body,
      /CPU does not support x86-64-v3/,
      `${helper} must recognize the x86-64-v3 emulation failure`,
    );
    assert.match(
      body,
      /Warning: skipping target .* because host emulation does not support x86-64-v3/,
      `${helper} must warn when it skips the target`,
    );
  }

  assert.match(script, /rpm --import/);
  assert.match(script, /dnf makecache -y/);
  assert.match(
    script,
    /dnf install -y --setopt=install_weak_deps=False trusttunnel trusttunnel-client/,
  );
  assert.match(script, /rpm -qi/);
  for (const field of ['Name', 'Version', 'Release', 'Architecture', 'License', 'URL']) {
    assert.match(
      script,
      new RegExp(`check_rpm_field \\S+ ${field} `),
      `missing rpm -qi field check for ${field}`,
    );
  }
  assert.match(script, /stat -c/);
  assert.ok(script.includes('640 root:trusttunnel'));
  assert.ok(script.includes('600 root:root'));
  assert.match(script, /find "\/etc\/systemd\/system" -type l/);

  const eraseIndex = script.indexOf('dnf remove -y trusttunnel');
  assert.notEqual(eraseIndex, -1, 'missing erase check');
  const afterErase = script.slice(eraseIndex);
  assert.match(afterErase, /getent passwd trusttunnel/);
  assert.match(afterErase, /getent group trusttunnel/);

  const negativeMatch = script.match(/negative_script='\n([\s\S]*?)\n'/);
  assert.ok(negativeMatch, 'missing negative_script block');
  const negativeScript = negativeMatch[1];
  assert.match(negativeScript, /dnf makecache -y/);
  assert.match(negativeScript, /signature/i);
  assert.match(negativeScript, /could not be verified/);
  assert.match(negativeScript, /Failed to retrieve GPG key/);
  assert.match(negativeScript, /Failed to read key from file/);
  assert.ok(
    !negativeScript.includes('signature|gpg'),
    'negative check grep must not match the key path',
  );
  assert.ok(
    !negativeScript.includes('rpm --import'),
    'negative check must not import the key',
  );
  assert.ok(
    !negativeScript.includes('keys/trusttunnel.asc'),
    'negative check must not copy the key',
  );

  assert.match(script, /rpm2cpio/);
  assert.match(script, /\bcpio\b/);
  assert.match(script, /qemu-aarch64/);
  assert.match(script, /aarch64/);
  assert.match(script, /--version/);

  assert.match(script, /rm -rf "\$TMP_DIR"/);
});

test('publish_workflow', () => {
  const yaml = read('.github/workflows/publish.yml');

  const onBlock = topLevelBlock(yaml, 'on');
  assert.match(onBlock, /^\s+workflow_dispatch:/m);
  assert.match(onBlock, /^\s+inputs:/m);
  assert.match(onBlock, /^\s+force:/m);
  assert.match(onBlock, /^\s+type:\s*boolean\s*$/m);
  assert.match(onBlock, /^\s+schedule:/m);
  assert.match(onBlock, /cron:\s*['"]0 6 \* \* \*['"]/);

  assert.ok(
    yaml.includes(`github.repository == '${repoSlug}'`),
    `publish workflow guard must check ${repoSlug}`,
  );
  assert.match(yaml, /github\.ref == 'refs\/heads\/master'/);

  const permissions = topLevelBlock(yaml, 'permissions');
  const permissionLines = permissions
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  for (const line of [
    'contents: write',
    'actions: write',
    'pages: write',
    'id-token: write',
  ]) {
    assert.ok(permissionLines.includes(line), `publish permissions missing ${line}`);
  }

  const concurrency = topLevelBlock(yaml, 'concurrency');
  assert.match(concurrency, /^\s+group:\s*publish-rpm-repo\s*$/m);
  assert.match(concurrency, /^\s+cancel-in-progress:\s*false\s*$/m);

  assert.match(yaml, /^\s+environment:\s*$/m);
  assert.match(yaml, /^\s+name:\s*github-pages\s*$/m);
  assert.match(
    yaml,
    /^\s+url:\s*\$\{\{\s*steps\.deployment\.outputs\.page_url\s*\}\}\s*$/m,
  );
  assert.match(yaml, /^\s+timeout-minutes:\s*30\s*$/m);

  const uses = usesEntries(yaml);
  for (const action of [
    'actions/checkout@',
    'actions/configure-pages@',
    'actions/upload-pages-artifact@',
    'actions/deploy-pages@',
  ]) {
    assert.ok(
      uses.some((entry) => entry.startsWith(action)),
      `publish workflow missing ${action}`,
    );
  }
  for (const entry of uses) {
    assert.match(entry, /^[^@]+@[0-9a-f]{40}$/, `uses must be pinned to a SHA: ${entry}`);
  }

  const stale = stepBlock(yaml, { name: 'Remove stale publish outputs' });
  assert.match(stale, /\bsite\b/);
  assert.match(stale, /\.publish-result\.json/);
  assert.match(stale, /rm -rf site \.publish-result\.json/);

  const build = stepBlock(yaml, { id: 'build' });
  assert.match(build, /^\s+continue-on-error:\s*true\s*$/m);
  assert.match(build, /GITHUB_TOKEN/);
  assert.match(build, /GITHUB_REPOSITORY/);
  assert.match(build, /RPM_REPO_GPG_PRIVATE_KEY/);
  assert.match(build, /trusttunnel-rpm-tools/);
  assert.match(build, /GITHUB_WORKSPACE:\/work/);
  assert.match(build, /-w \/work /);
  assert.match(build, /if \[ -z "\$\{RPM_REPO_GPG_PRIVATE_KEY\}" \]; then/);
  assert.match(build, /GNUPGHOME="\$\(mktemp -d\)"/);
  assert.match(build, /chmod 0700 "\$GNUPGHOME"/);
  assert.match(build, /gpg --batch --import/);
  assert.match(build, /\bnpm test\b/);
  assert.match(build, /node scripts\/build-repo\.js/);
  assert.match(
    build,
    /--root \/work --site \/work\/site --publish --sign --result \/work\/\.publish-result\.json/,
  );
  assert.match(build, /--force/);

  const result = stepBlock(yaml, { id: 'result' });
  assert.match(result, /\.publish-result\.json/);
  assert.match(result, /existsSync/);
  assert.match(result, /process\.exit\(1\)/);
  assert.match(result, /steps\.build\.outcome/);
  assert.match(result, /published/);
  assert.match(result, /changed/);
  assert.match(result, /has_errors/);
  assert.match(
    result,
    /execFileSync\(\s*'git',\s*\[\s*'status',\s*'--porcelain',\s*'--',\s*'versions\.json',\s*'assets\.json'\s*\]/s,
  );
  assert.match(result, /packageErrors/);
  assert.match(result, /topLevelErrors/);
  assert.match(result, /GITHUB_OUTPUT/);

  const configurePages = stepBlock(yaml, { name: 'Configure Pages' });
  assert.match(configurePages, /uses:\s*actions\/configure-pages@[0-9a-f]{40}/);
  assert.match(
    configurePages,
    /^\s+if:\s*steps\.result\.outputs\.published == 'true'\s*$/m,
  );

  const uploadPages = stepBlock(yaml, { name: 'Upload Pages artifact' });
  assert.match(uploadPages, /uses:\s*actions\/upload-pages-artifact@[0-9a-f]{40}/);
  assert.match(uploadPages, /^\s+path:\s*site\s*$/m);
  assert.match(uploadPages, /^\s+if:\s*steps\.result\.outputs\.published == 'true'\s*$/m);

  const deployPages = stepBlock(yaml, { name: 'Deploy to GitHub Pages' });
  assert.match(deployPages, /uses:\s*actions\/deploy-pages@[0-9a-f]{40}/);
  assert.match(deployPages, /^\s+id:\s*deployment\s*$/m);
  assert.match(deployPages, /^\s+if:\s*steps\.result\.outputs\.published == 'true'\s*$/m);

  const commit = stepBlock(yaml, { name: 'Commit published state' });
  assert.match(commit, /^\s+if:\s*steps\.result\.outputs\.changed == 'true'\s*$/m);
  assert.ok(commit.includes('git config user.name "github-actions[bot]"'));
  assert.ok(
    commit.includes(
      'git config user.email "41898282+github-actions[bot]@users.noreply.github.com"',
    ),
  );
  assert.ok(commit.includes('git add versions.json assets.json'));
  assert.ok(commit.includes('chore: bump RPM package versions'));
  assert.ok(commit.includes('git push origin master'));

  const dispatch = stepBlock(yaml, { name: 'Dispatch the test workflow' });
  assert.match(dispatch, /^\s+if:\s*steps\.result\.outputs\.published == 'true'\s*$/m);
  assert.match(dispatch, /GH_TOKEN:\s*\$\{\{\s*secrets\.GITHUB_TOKEN\s*\}\}/);
  assert.ok(
    dispatch.includes(
      'gh workflow run test.yml --repo "$GITHUB_REPOSITORY" --ref master',
    ),
  );
  assert.match(dispatch, /for attempt in 1 2 3/);

  const final = stepBlock(yaml, { name: 'Fail on publish errors' });
  assert.match(final, /^\s+if:\s*always\(\)\s*$/m);
  assert.match(final, /steps\.build\.outcome/);
  assert.match(final, /steps\.result\.outputs\.has_errors/);

  const deployIndex = yaml.indexOf('- name: Deploy to GitHub Pages');
  const commitIndex = yaml.indexOf('- name: Commit published state');
  const dispatchIndex = yaml.indexOf('- name: Dispatch the test workflow');
  const finalIndex = yaml.indexOf('- name: Fail on publish errors');
  assert.ok(
    deployIndex !== -1 &&
      commitIndex !== -1 &&
      dispatchIndex !== -1 &&
      finalIndex !== -1,
    'missing expected publish steps',
  );
  assert.ok(deployIndex < commitIndex);
  assert.ok(commitIndex < dispatchIndex);
  assert.ok(dispatchIndex < finalIndex);
});
