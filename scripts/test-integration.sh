#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

TMP_DIR="$(mktemp -d "$REPO_ROOT/.integration-tmp.XXXXXX")"
LOG_DIR="$TMP_DIR/logs"
SITE_DIR="$TMP_DIR/site"
mkdir -p "$LOG_DIR"

cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

run_logged() {
  local name="$1"
  shift
  local log="$LOG_DIR/$name.log"
  if ! "$@" >"$log" 2>&1; then
    echo "Step failed: $name" >&2
    cat "$log" >&2
    return 1
  fi
}

slug() {
  printf "%s" "$1" | tr "/:@." "____"
}

run_target() {
  local image="$1"
  local script="$2"
  local log="$LOG_DIR/target-$(slug "$image").log"
  local status=0
  docker run --rm --platform linux/amd64 \
    -v "$SITE_DIR:/repo:ro" \
    "$image" bash -c "$script" >"$log" 2>&1 || status=$?
  if [ "$status" -ne 0 ]; then
    local host_arch
    host_arch="$(uname -m)"
    if [ "$host_arch" = "arm64" ] || [ "$host_arch" = "aarch64" ]; then
      if grep -q "CPU does not support x86-64-v3" "$log"; then
        echo "Warning: skipping target $image because host emulation does not support x86-64-v3" >&2
        return 0
      fi
    fi
    echo "Target check failed for $image (exit $status). Log:" >&2
    cat "$log" >&2
  fi
  return "$status"
}

run_negative_target() {
  local image="$1"
  local script="$2"
  local log="$LOG_DIR/negative-$(slug "$image").log"
  local status=0
  docker run --rm --platform linux/amd64 \
    -v "$SITE_DIR:/repo:ro" \
    "$image" bash -c "$script" >"$log" 2>&1 || status=$?
  if [ "$status" -ne 0 ]; then
    local host_arch
    host_arch="$(uname -m)"
    if [ "$host_arch" = "arm64" ] || [ "$host_arch" = "aarch64" ]; then
      if grep -q "CPU does not support x86-64-v3" "$log"; then
        echo "Warning: skipping target $image because host emulation does not support x86-64-v3" >&2
        return 0
      fi
    fi
    echo "Negative key check failed for $image (exit $status). Log:" >&2
    cat "$log" >&2
  fi
  return "$status"
}

key_script='
set -euo pipefail
export GNUPGHOME="$(mktemp -d)"
chmod 0700 "$GNUPGHOME"
gpg --batch --pinentry-mode loopback --passphrase "" --quick-generate-key "TrustTunnel Test Signing Key" rsa4096 sign never
fingerprint="$(gpg --batch --with-colons --list-secret-keys | grep "^fpr:" | cut -d: -f10 | head -n 1)"
if [ -z "$fingerprint" ]; then
  echo "Failed to read the fingerprint of the generated key" >&2
  exit 1
fi
gpg --batch --pinentry-mode loopback --passphrase "" --armor --export-secret-keys "$fingerprint" > /out/private-key.asc
gpgconf --kill all
echo "Generated ephemeral signing key $fingerprint"
'

install_script='
set -euo pipefail

check_rpm_field() {
  local pkg="$1"
  local field="$2"
  local pattern="$3"
  if ! rpm -qi "$pkg" | grep -Eq "^${field}[[:space:]]*:[[:space:]]*${pattern}[[:space:]]*$"; then
    echo "Unexpected rpm -qi field $field for $pkg" >&2
    rpm -qi "$pkg" >&2
    exit 1
  fi
}

check_rpm_files() {
  local pkg="$1"
  shift
  local listing
  listing="$(rpm -ql "$pkg")"
  for expected in "$@"; do
    if ! printf "%s\n" "$listing" | grep -Fxq "$expected"; then
      echo "rpm -ql $pkg is missing $expected" >&2
      printf "%s\n" "$listing" >&2
      exit 1
    fi
  done
}

check_owner_mode() {
  local path="$1"
  local expected="$2"
  local actual
  actual="$(stat -c "%a %U:%G" "$path")"
  if [ "$actual" != "$expected" ]; then
    echo "Unexpected owner and mode for $path: $actual (expected $expected)" >&2
    exit 1
  fi
}

check_unit_file() {
  local unit="$1"
  if [ ! -f "/usr/lib/systemd/system/$unit" ]; then
    echo "Missing unit file /usr/lib/systemd/system/$unit" >&2
    exit 1
  fi
}

install -d -m 0755 /etc/pki/rpm-gpg
cp /repo/keys/trusttunnel.asc /etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel
chmod 0644 /etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel

printf "%s\n" \
  "[trusttunnel]" \
  "name=TrustTunnel" \
  "baseurl=file:///repo" \
  "enabled=1" \
  "gpgcheck=1" \
  "repo_gpgcheck=1" \
  "gpgkey=file:///etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel" \
  > /etc/yum.repos.d/trusttunnel.repo

rpm --import /etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel
dnf makecache -y
dnf install -y --setopt=install_weak_deps=False trusttunnel trusttunnel-client

endpoint_version="$(trusttunnel_endpoint --version 2>&1)"
printf "%s\n" "$endpoint_version" | grep -Eq "[0-9]+\.[0-9]+\.[0-9]+"
client_version="$(trusttunnel_client --version 2>&1)"
printf "%s\n" "$client_version" | grep -Eq "[0-9]+\.[0-9]+\.[0-9]+"

check_rpm_field trusttunnel Name "trusttunnel"
check_rpm_field trusttunnel Version "[0-9]+\.[0-9]+\.[0-9]+"
check_rpm_field trusttunnel Release "1"
check_rpm_field trusttunnel Architecture "x86_64"
check_rpm_field trusttunnel License "Apache-2\.0"
check_rpm_field trusttunnel URL "https://github\.com/TrustTunnel/TrustTunnel"

check_rpm_field trusttunnel-client Name "trusttunnel-client"
check_rpm_field trusttunnel-client Version "[0-9]+\.[0-9]+\.[0-9]+"
check_rpm_field trusttunnel-client Release "1"
check_rpm_field trusttunnel-client Architecture "x86_64"
check_rpm_field trusttunnel-client License "Apache-2\.0"
check_rpm_field trusttunnel-client URL "https://github\.com/TrustTunnel/TrustTunnelClient"

check_rpm_files trusttunnel \
  /usr/bin/trusttunnel_endpoint \
  /usr/lib/systemd/system/trusttunnel.service \
  /etc/trusttunnel \
  /etc/trusttunnel/vpn.toml \
  /etc/trusttunnel/hosts.toml \
  /usr/share/licenses/trusttunnel/LICENSE \
  /usr/share/doc/trusttunnel/README.md

check_rpm_files trusttunnel-client \
  /usr/bin/trusttunnel_client \
  /usr/lib/systemd/system/trusttunnel-client.service \
  /etc/trusttunnel \
  /etc/trusttunnel/client.toml \
  /usr/share/licenses/trusttunnel-client/LICENSE \
  /usr/share/doc/trusttunnel-client/README.md

check_owner_mode /etc/trusttunnel/vpn.toml "640 root:trusttunnel"
check_owner_mode /etc/trusttunnel/hosts.toml "640 root:trusttunnel"
check_owner_mode /etc/trusttunnel/client.toml "600 root:root"

check_unit_file trusttunnel.service
check_unit_file trusttunnel-client.service

if find "/etc/systemd/system" -type l \( -name "trusttunnel.service" -o -name "trusttunnel-client.service" \) 2>/dev/null | grep -q .; then
  echo "Found unexpected systemd enablement symlink" >&2
  find "/etc/systemd/system" -type l \( -name "trusttunnel.service" -o -name "trusttunnel-client.service" \) >&2
  exit 1
fi

getent passwd trusttunnel >/dev/null
getent group trusttunnel >/dev/null

dnf remove -y trusttunnel

if rpm -q trusttunnel >/dev/null 2>&1; then
  echo "trusttunnel is still installed after removal" >&2
  exit 1
fi
for path in \
  /usr/bin/trusttunnel_endpoint \
  /usr/lib/systemd/system/trusttunnel.service \
  /etc/trusttunnel/vpn.toml \
  /etc/trusttunnel/hosts.toml \
  /usr/share/licenses/trusttunnel/LICENSE \
  /usr/share/doc/trusttunnel/README.md; do
  if [ -e "$path" ]; then
    echo "$path still exists after removing trusttunnel" >&2
    exit 1
  fi
done
if [ ! -f /etc/trusttunnel/client.toml ]; then
  echo "trusttunnel-client config disappeared with trusttunnel" >&2
  exit 1
fi
getent passwd trusttunnel >/dev/null
getent group trusttunnel >/dev/null
'

negative_script='
set -euo pipefail

rm -f /etc/yum.repos.d/*.repo
printf "%s\n" \
  "[trusttunnel]" \
  "name=TrustTunnel" \
  "baseurl=file:///repo" \
  "enabled=1" \
  "gpgcheck=1" \
  "repo_gpgcheck=1" \
  "gpgkey=file:///etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel" \
  > /etc/yum.repos.d/trusttunnel.repo

makecache_status=0
# dnf5 treats an unavailable repository as a warning unless this option is disabled.
dnf makecache -y --setopt=skip_if_unavailable=False > /tmp/negative-makecache.log 2>&1 || makecache_status=$?
if [ "$makecache_status" -eq 0 ]; then
  echo "dnf makecache succeeded without a repository key" >&2
  exit 1
fi
if ! grep -Eiq "signature|could not be verified|verification failed|Failed to retrieve GPG key|Failed to read key from file" /tmp/negative-makecache.log; then
  echo "dnf makecache failed without a signature error" >&2
  cat /tmp/negative-makecache.log >&2
  exit 1
fi
echo "dnf makecache failed as expected without the key"
'

qemu_script='
set -euo pipefail

work_dir="$(mktemp -d)"
trap "rm -rf \"$work_dir\"" EXIT

qemu_bin="$(command -v qemu-aarch64-static || command -v qemu-aarch64 || true)"
if [ -z "$qemu_bin" ]; then
  echo "qemu-aarch64 binary not found" >&2
  exit 1
fi

extract_and_check() {
  local pkg="$1"
  local binary="$2"
  local rpm
  rpm="$(find /out/site -maxdepth 1 -name "${pkg}-[0-9]*.aarch64.rpm" | head -n 1)"
  if [ -z "$rpm" ]; then
    echo "Missing aarch64 RPM for $pkg" >&2
    exit 1
  fi
  mkdir -p "$work_dir/$pkg"
  ( cd "$work_dir/$pkg" && rpm2cpio "$rpm" | cpio -idm --quiet )
  local output
  output="$("$qemu_bin" "$work_dir/$pkg/usr/bin/$binary" --version 2>&1)"
  printf "%s\n" "$output" | grep -Eq "[0-9]+\.[0-9]+\.[0-9]+"
  echo "$pkg aarch64 version: $output"
}

extract_and_check trusttunnel trusttunnel_endpoint
extract_and_check trusttunnel-client trusttunnel_client
'

TARGET_IMAGES=(
  "almalinux:8@sha256:974135fa35c47f8406ae9f81e8479fe0c372bdd64244a48770848466ceb694ce"
  "almalinux:9@sha256:1a53e1f464e0c45e33fa151792506425d07daed052ede38b106a3926f1a73019"
  "almalinux:10@sha256:c2c2bc66b35d7c160d5f36a2fdb101a14f1ef826fe484bc71ad2a913ce8fdc03"
  "fedora:44@sha256:b189269dfee735c54ebcd3b4e43ff2dc0d4a4b07855468970217c9df57968eb0"
  "fedora:45@sha256:53d138f25f6738257c78553d51369b662efc0e0eb1cd1556a2fe0ad5a115be88"
)

echo "Building the test image"
run_logged build-test docker build --target test -t trusttunnel-rpm-test .

echo "Building the tools image"
run_logged build-tools docker build --target tools -t trusttunnel-rpm-tools .

echo "Generating an ephemeral signing key"
run_logged generate-key docker run --rm \
  --user "$(id -u):$(id -g)" \
  -e HOME=/tmp \
  -v "$TMP_DIR:/out" \
  trusttunnel-rpm-test \
  bash -c "$key_script"

PRIVATE_KEY="$(cat "$TMP_DIR/private-key.asc")"
TOKEN_ARGS=()
if [ -n "${GITHUB_TOKEN:-}" ]; then
  TOKEN_ARGS=(-e GITHUB_TOKEN)
fi

echo "Building packages and the signed site"
run_logged build-site docker run --rm \
  --user "$(id -u):$(id -g)" \
  -e HOME=/tmp \
  -e RPM_REPO_GPG_PRIVATE_KEY="$PRIVATE_KEY" \
  ${TOKEN_ARGS[@]+"${TOKEN_ARGS[@]}"} \
  -v "$REPO_ROOT:/work" \
  -v "$TMP_DIR:/out" \
  -w /work \
  trusttunnel-rpm-tools \
  node scripts/build-repo.js --root /work --sign --site /out/site

for image in "${TARGET_IMAGES[@]}"; do
  echo "Testing target $image"
  run_target "$image" "$install_script"
  run_negative_target "$image" "$negative_script"
done

echo "Checking aarch64 binaries under QEMU"
run_logged qemu-aarch64 docker run --rm \
  --user "$(id -u):$(id -g)" \
  -e HOME=/tmp \
  -v "$TMP_DIR:/out" \
  trusttunnel-rpm-test \
  bash -c "$qemu_script"

echo "Integration test passed"
