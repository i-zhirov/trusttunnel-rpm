const fallbackSlug = 'i-zhirov/trusttunnel-rpm';

const envSlug = process.env.GITHUB_REPOSITORY;

export const repoSlug = envSlug && envSlug.trim() ? envSlug.trim() : fallbackSlug;

export const defaultBranch = 'master';

const [owner, name] = repoSlug.split('/');

export const repoUrl = `https://github.com/${repoSlug}`;

export const pagesUrl = `https://${owner}.github.io/${name}/`;

export const keyPath = 'keys/trusttunnel.asc';

export const keyUrl = `${pagesUrl}${keyPath}`;

export const keyInstallPath = '/etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel';

export const repoFileName = 'trusttunnel.repo';

export const repoFileUrl = `${pagesUrl}${repoFileName}`;

export const templateValues = {
  pagesUrl,
  keyUrl,
  keyInstallPath,
  repoFileUrl,
};
