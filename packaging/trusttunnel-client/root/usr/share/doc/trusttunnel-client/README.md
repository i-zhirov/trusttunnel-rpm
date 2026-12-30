# TrustTunnel VPN client

This package installs the TrustTunnel VPN client.

## Setup

Generate the client configuration with the setup wizard:

```sh
sudo trusttunnel_client --setup-wizard --settings /etc/trusttunnel/client.toml
```

Generated configs can contain credentials. Keep `/etc/trusttunnel/client.toml`
owned by `root:root` with mode `0600`.

Enable and start the service:

```sh
sudo systemctl enable --now trusttunnel-client.service
```
