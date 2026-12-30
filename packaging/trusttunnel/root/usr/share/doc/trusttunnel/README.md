# TrustTunnel endpoint

This package installs the TrustTunnel endpoint service.

## Setup

Generate the endpoint configuration with the setup wizard:

```sh
sudo trusttunnel_endpoint --setup-wizard
```

Ensure that the configuration files are readable by group `trusttunnel`:

```sh
sudo chown root:trusttunnel /etc/trusttunnel/vpn.toml /etc/trusttunnel/hosts.toml
sudo chmod 0640 /etc/trusttunnel/vpn.toml /etc/trusttunnel/hosts.toml
```

Enable and start the service:

```sh
sudo systemctl enable --now trusttunnel.service
```

## Removal

Removing the package stops the service and removes the package files, but it
keeps the `trusttunnel` user, the `trusttunnel` group, and
`/var/lib/trusttunnel`. To clean them up manually, run:

```sh
sudo userdel trusttunnel
sudo groupdel trusttunnel
sudo rm -rf /var/lib/trusttunnel
```
