# TrustTunnel RPM repository

Signed TrustTunnel RPM packages for the `trusttunnel-client` and `trusttunnel`
(endpoint). The packages are served from the repository landing page at
https://i-zhirov.github.io/trusttunnel-rpm/.

## Supported distributions and architectures

Supported distributions are Fedora and RHEL/CentOS 8 and later, including
CentOS Stream, Rocky Linux, and AlmaLinux. One package asset set serves all
of them.

| Architecture | Upstream binary |
| --- | --- |
| `x86_64` | `linux-x86_64` |
| `aarch64` | `linux-aarch64` |

Other architectures, including `armv7hl`, `mips`, and `mipsel`, are not
packaged.

## Install

Download the repository key and the repository file, import the key, and
install the packages:

```sh
sudo curl -fsSL https://i-zhirov.github.io/trusttunnel-rpm/keys/trusttunnel.asc -o /etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel
sudo curl -fsSL https://i-zhirov.github.io/trusttunnel-rpm/trusttunnel.repo -o /etc/yum.repos.d/trusttunnel.repo
sudo rpm --import /etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel
sudo dnf makecache
sudo dnf install trusttunnel-client trusttunnel
```

Install only the client package (`trusttunnel-client`) or only the endpoint
package (`trusttunnel`) if you do not need both.

## Repository key

The repository key fingerprint is shown on the repository landing page.
Compare the downloaded key with that fingerprint before you trust the
repository:

```sh
gpg --show-keys --with-colons /etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel
```

The key is stored at `/etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel` and the
repository file lives at `/etc/yum.repos.d/trusttunnel.repo`. Both package
and repository metadata signatures are checked.

## Endpoint setup

The `trusttunnel` package installs the endpoint binary, the systemd unit,
and the config skeletons. It does not enable or start the service.

Run the setup wizard:

```sh
sudo trusttunnel_endpoint --setup-wizard
```

The wizard suggests these paths under `/etc/trusttunnel/`:

- `/etc/trusttunnel/credentials.toml`
- `/etc/trusttunnel/rules.toml`
- `/etc/trusttunnel/vpn.toml`
- `/etc/trusttunnel/hosts.toml`
- `/etc/trusttunnel/certificate.pem`
- `/etc/trusttunnel/private_key.pem`

Generated files must stay readable by group `trusttunnel`. Fix the
permissions of the main config files after running the wizard:

```sh
sudo chown root:trusttunnel /etc/trusttunnel/vpn.toml /etc/trusttunnel/hosts.toml
sudo chmod 0640 /etc/trusttunnel/vpn.toml /etc/trusttunnel/hosts.toml
```

Enable and start the service:

```sh
sudo systemctl enable --now trusttunnel.service
```

## Client setup

The `trusttunnel-client` package installs the client binary, the systemd
unit, and a config skeleton. It does not enable or start the service.

Run the setup wizard:

```sh
sudo trusttunnel_client --setup-wizard --settings /etc/trusttunnel/client.toml
```

Generated client configs can contain credentials. The config file
`/etc/trusttunnel/client.toml` is installed with mode `0600 root:root`. Keep
it readable only by root.

Enable and start the service:

```sh
sudo systemctl enable --now trusttunnel-client.service
```

## Upgrade

Upgrade both packages:

```sh
sudo dnf upgrade trusttunnel trusttunnel-client
```

`dnf upgrade` picks up new versions from the repository automatically.

## Removal and cleanup

Remove the packages:

```sh
sudo dnf remove trusttunnel trusttunnel-client
```

RPM has no purge command.

Erasing the packages removes the binaries, the systemd units, and unmodified
config files. Per Fedora packaging guidelines, RPM erase keeps the
`trusttunnel` user and group and the `/var/lib/trusttunnel` state directory.
Remove them manually when you no longer need them:

```sh
sudo userdel trusttunnel
sudo groupdel trusttunnel
sudo rm -rf /var/lib/trusttunnel
```

If you modified a config file, RPM keeps the modified copy as `.rpmsave`
when the package is erased or the config file is replaced.

## Troubleshooting

- **No `/dev/net/tun` device**: load the TUN module with
  `sudo modprobe tun` and check that the module is available on the host.
- **DNS setup warnings**: the client uses `resolvectl` from
  `systemd-resolved` for system DNS setup. Without it the client warns and
  continues with the default resolver.
  RHEL 8 has no systemd-resolved package. dnf skips the unavailable weak
  dependency there.
- **Endpoint permission errors**: fix ownership and group with
  `sudo chown root:trusttunnel /etc/trusttunnel/vpn.toml /etc/trusttunnel/hosts.toml`
  and mode with `sudo chmod 0640 /etc/trusttunnel/vpn.toml /etc/trusttunnel/hosts.toml`.
  Wizard-generated files must stay readable by group `trusttunnel`.
- **Metadata signature check fails**: import the repository key with
  `sudo rpm --import /etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel` and verify
  the key fingerprint against the landing page. Without the key,
  `dnf makecache` fails the repository signature check.
- **dnf5 key-import issues**: dnf5 can fail to import a remote `https://`
  key for repository metadata checks. The repository file uses the local
  key path `file:///etc/pki/rpm-gpg/RPM-GPG-KEY-trusttunnel`; make sure the
  key file exists and was imported with `rpm --import`.

## Upstream documentation

- TrustTunnel endpoint: https://github.com/TrustTunnel/TrustTunnel
- TrustTunnel client: https://github.com/TrustTunnel/TrustTunnelClient
