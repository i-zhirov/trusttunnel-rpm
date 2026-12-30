import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  keyInstallPath,
  keyUrl,
  pagesUrl,
  repoFileUrl,
} from './config.js';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

function read(path) {
  return readFileSync(join(root, path), 'utf8');
}

function hasMarkdownTableWith(text, cells) {
  const lines = text.split(/\r?\n/);
  let table = [];
  const tables = [];
  for (const line of lines) {
    if (/^\s*\|/.test(line)) {
      table.push(line);
    } else if (table.length > 0) {
      tables.push(table);
      table = [];
    }
  }
  if (table.length > 0) tables.push(table);
  return tables.some((rows) => {
    const textOfTable = rows.join('\n');
    return (
      rows.some((row) => /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/.test(row)) &&
      cells.every((cell) => textOfTable.includes(cell))
    );
  });
}

test('readme_install_commands', () => {
  const readme = read('README.md');
  assert.ok(
    readme
      .split(/\r?\n/)
      .some((line) => line.trim() === `${pagesUrl}.`),
    `missing landing page ${pagesUrl}`,
  );
  assert.ok(readme.includes(keyUrl), `missing key URL ${keyUrl}`);
  assert.ok(readme.includes(keyInstallPath), `missing key install path ${keyInstallPath}`);
  assert.ok(readme.includes(repoFileUrl), `missing repository file URL ${repoFileUrl}`);
  assert.ok(readme.includes('/etc/yum.repos.d/trusttunnel.repo'));

  const commands = [
    `sudo curl -fsSL ${keyUrl} -o ${keyInstallPath}`,
    `sudo curl -fsSL ${repoFileUrl} -o /etc/yum.repos.d/trusttunnel.repo`,
    `sudo rpm --import ${keyInstallPath}`,
    'sudo dnf makecache',
    'sudo dnf install trusttunnel-client trusttunnel',
  ];
  for (const command of commands) {
    assert.ok(readme.includes(command), `missing install command: ${command}`);
  }
  assert.ok(
    readme.includes(
      'The repository key fingerprint is shown on the repository landing page.',
    ),
  );
  assert.ok(
    readme.includes(
      `gpg --show-keys --with-colons ${keyInstallPath}`,
    ),
  );
});

test('readme_platform_support', () => {
  const readme = read('README.md');
  for (const term of [
    'Fedora',
    'RHEL',
    'CentOS 8',
    'CentOS Stream',
    'Rocky',
    'AlmaLinux',
  ]) {
    assert.ok(readme.includes(term), `missing platform ${term}`);
  }
  assert.ok(hasMarkdownTableWith(readme, ['x86_64', 'aarch64']));
});

test('readme_services_and_config', () => {
  const readme = read('README.md');
  assert.ok(readme.includes('sudo trusttunnel_endpoint --setup-wizard'));
  for (const path of [
    'credentials.toml',
    'rules.toml',
    'vpn.toml',
    'hosts.toml',
    'certificate.pem',
    'private_key.pem',
  ]) {
    assert.ok(readme.includes(`/etc/trusttunnel/${path}`), `missing ${path}`);
  }
  assert.ok(
    readme.includes(
      'sudo chown root:trusttunnel /etc/trusttunnel/vpn.toml /etc/trusttunnel/hosts.toml',
    ),
  );
  assert.ok(
    readme.includes(
      'sudo chmod 0640 /etc/trusttunnel/vpn.toml /etc/trusttunnel/hosts.toml',
    ),
  );
  assert.ok(readme.includes('sudo systemctl enable --now trusttunnel.service'));
  assert.ok(
    readme.includes(
      'sudo trusttunnel_client --setup-wizard --settings /etc/trusttunnel/client.toml',
    ),
  );
  assert.ok(readme.includes('Generated client configs can contain credentials.'));
  assert.ok(readme.includes('0600 root:root'));
  assert.ok(
    readme.includes('sudo systemctl enable --now trusttunnel-client.service'),
  );
});

test('readme_upgrade_removal_cleanup', () => {
  const readme = read('README.md');
  assert.ok(readme.includes('sudo dnf upgrade trusttunnel trusttunnel-client'));
  assert.ok(readme.includes('sudo dnf remove trusttunnel trusttunnel-client'));
  assert.ok(readme.includes('RPM has no purge command.'));
  assert.ok(readme.includes('.rpmsave'));
  assert.ok(readme.includes('sudo userdel trusttunnel'));
  assert.ok(readme.includes('sudo groupdel trusttunnel'));
  assert.ok(readme.includes('sudo rm -rf /var/lib/trusttunnel'));
});

test('readme_troubleshooting_and_links', () => {
  const readme = read('README.md');
  for (const term of [
    'sudo modprobe tun',
    'resolvectl',
    'systemd-resolved',
    'RHEL 8 has no systemd-resolved package.',
    'sudo chown root:trusttunnel',
    'sudo chmod 0640',
    'rpm --import',
    'dnf5',
    'file:///etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel',
    'https://github.com/TrustTunnel/TrustTunnel',
    'https://github.com/TrustTunnel/TrustTunnelClient',
  ]) {
    assert.ok(readme.includes(term), `missing troubleshooting term: ${term}`);
  }
});

test('development_commands', () => {
  const development = read('DEVELOPMENT.md');
  for (const term of [
    'npm test',
    'node --test scripts/packages.test.js',
    'bash scripts/test-integration.sh',
    'docker build --target tools -t trusttunnel-rpm-tools .',
    'docker build --target test -t trusttunnel-rpm-test .',
    'unit',
    'contract',
    'integration',
  ]) {
    assert.ok(development.includes(term), `missing development command term: ${term}`);
  }
});

test('development_signing_key', () => {
  const development = read('DEVELOPMENT.md');
  for (const term of [
    'RPM_REPO_GPG_PRIVATE_KEY',
    'gpg --batch --pinentry-mode loopback --passphrase "" --quick-generate-key "TrustTunnel RPM Repository Signing Key" rsa4096 sign never',
    'RSA 4096',
    'OpenPGP version 4',
    'sign-only',
    'The private key exists only in the GitHub Actions secret RPM_REPO_GPG_PRIVATE_KEY.',
    'automated rotation is out of scope',
    'Replace the secret `RPM_REPO_GPG_PRIVATE_KEY` with the new key material',
    'Delete old GitHub Release assets and releases',
    'clear old `assets.json` entries',
    'Run the publish workflow with `force`',
    'must download and `rpm --import` the new key again',
    'Every retained `.rpm` verifies with the new key before deploy.',
    'pgp/upstream-release.asc',
    '28645AC9776EC4C00BCE2AFC0FE641E7235E2EC6',
  ]) {
    assert.ok(development.includes(term), `missing signing key term: ${term}`);
  }
});

test('development_revision_and_publish_rules', () => {
  const development = read('DEVELOPMENT.md');
  for (const term of [
    "bump the revised package's revision field in scripts/packages.js",
    'npm test',
    'Commit and push to `master`',
    'assets are never overwritten',
    '`--publish` is CI-only',
    'RPM has no purge while Debian has purge',
  ]) {
    assert.ok(development.includes(term), `missing publish rule term: ${term}`);
  }
});

test('development_first_publish', () => {
  const development = read('DEVELOPMENT.md');
  for (const term of [
    'Create the GitHub repository `i-zhirov/trusttunnel-rpm` with default branch `master`.',
    'RPM_REPO_GPG_PRIVATE_KEY',
    'Enable GitHub Pages with source GitHub Actions.',
    'Allow Actions to push to `master`.',
    'Run `publish.yml` manually with `force`',
    'keys/trusttunnel.asc',
    'trusttunnel.repo',
    'repodata/repomd.xml',
    'repodata/repomd.xml.asc',
    'AlmaLinux 8',
    'Fedora 45',
    'Announce the repository.',
    'Push the repository commits, including the workflow files, to `master` before you run the workflow.',
    'gh secret set RPM_REPO_GPG_PRIVATE_KEY --repo i-zhirov/trusttunnel-rpm',
    'Settings > Pages > Build and deployment > Source: GitHub Actions',
    'Settings > Actions > General > Workflow permissions > Read and write permissions',
    'gh workflow run publish.yml --repo i-zhirov/trusttunnel-rpm --ref master -f force=true',
    'chore: bump RPM package versions',
    'dispatches the `test.yml` workflow',
    'repodata/repomd.xml.asc',
    'gpg --show-keys --with-colons trusttunnel-rpm-key.asc',
    'docker run --rm --platform linux/amd64 "$image"',
    'trusttunnel_endpoint --version',
    'trusttunnel_client --version',
  ]) {
    assert.ok(development.includes(term), `missing first publish term: ${term}`);
  }
});

test('development_org_move_checklist', () => {
  const development = read('DEVELOPMENT.md');
  for (const term of [
    'transfer feature',
    'tags, releases, and `.rpm` assets',
    'scripts/config.js',
    'workflow guard',
    'README URLs',
    'run `npm test`',
    'recreate `RPM_REPO_GPG_PRIVATE_KEY` with the same key material',
    'Pages settings',
    'allow Actions to push to `master`',
    'Run `publish.yml` manually with `force`',
    'Announce the new repository file URL and key URL',
    'users replace `trusttunnel.repo` because `baseurl` changes',
    'no test file edits are required',
  ]) {
    assert.ok(development.includes(term), `missing organization move term: ${term}`);
  }
});
