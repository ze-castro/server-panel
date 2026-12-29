<p align="center">
  <img src="static/icon-512.png" width="112" alt="Server icon" />
</p>

<h1 align="center">Server</h1>

A self-hosted web panel for a Linux server, with two sides:

- **Left:** live stats (CPU, GPU, memory, swap, disks, load, network, containers), temperatures (CPU, GPU, physical disks) and restart and shut down buttons.
- **Right:** a live SSH terminal and a log viewer for the systemd journal and Docker containers.

![Server: stats and power buttons on the left, SSH terminal on the right](docs/screenshot.png)

The app runs in Docker and reaches the server over SSH. It needs a Linux server with systemd; Docker is optional and only needed for the container list and container logs.

> **The app has no login of its own.** Anyone who can open it gets a shell on your server. Only expose it behind an authenticating proxy, such as Cloudflare Access, Authelia, or a VPN.

## Run locally

1. Create a key for your machine and authorize it on the server:

   ```sh
   ssh-keygen -t ed25519 -N '' -C server-dev -f ~/.ssh/server_dev
   ssh-copy-id -i ~/.ssh/server_dev.pub youruser@SERVER_IP
   ```

   To use an existing key that has a passphrase, set `SSH_KEY_PASSPHRASE` in `.env`.

2. On the server, get the host key fingerprint:

   ```sh
   ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub | awk '{print $2}'
   ```

3. Create the env file and fill in the local section:

   ```sh
   cp .env.example .env
   ```

4. Start it:

   ```sh
   bun install
   bun run dev                  # http://localhost:5173, hot reload
   # or
   docker compose up --build    # http://localhost:3010, production build
   ```

## Host it

Every push to `main` publishes `ghcr.io/<owner>/<repo>:latest` through GitHub Actions. The server only needs `compose.yaml`, `.env` and an SSH key.

```sh
mkdir -p ~/server/secrets && cd ~/server
curl -fsSLO https://raw.githubusercontent.com/OWNER/REPO/main/compose.yaml
curl -fsSL https://raw.githubusercontent.com/OWNER/REPO/main/.env.example -o .env

# 1. Key for the container, accepted only from Docker networks
ssh-keygen -t ed25519 -N '' -C server -f secrets/ssh_key
sudo chown 1000:1000 secrets/ssh_key && chmod 600 secrets/ssh_key
echo "from=\"172.16.0.0/12\",no-agent-forwarding,no-port-forwarding,no-X11-forwarding $(cat secrets/ssh_key.pub)" >> ~/.ssh/authorized_keys

# 2. Passwordless reboot/poweroff only
echo "$USER ALL=(root) NOPASSWD: /usr/bin/systemctl reboot, /usr/bin/systemctl poweroff" \
  | sudo tee /etc/sudoers.d/server && sudo chmod 440 /etc/sudoers.d/server

# 3. Disk temperatures: passwordless smartctl, only with the exact arguments the panel uses.
# The rule uses regular expressions (sudo 1.9.10+) rather than *, which would also match extra options.
# It is checked before being installed, because a broken sudoers file can lock you out of sudo.
sudo apt install smartmontools
rule=$(mktemp)
cat > "$rule" <<EOF
$USER ALL=(root) NOPASSWD: /usr/sbin/smartctl ^--json=c -n standby -A -l scttempsts /dev/sd[a-z]+\$, /usr/sbin/smartctl ^--json=c -i -A /dev/nvme[0-9]+n[0-9]+\$
EOF
sudo visudo -cf "$rule" && sudo install -m 440 -o root -g root "$rule" /etc/sudoers.d/server-smartctl
rm -f "$rule"

# 4. Read the journal and Docker (log out and back in afterwards)
sudo usermod -aG docker,systemd-journal $USER

# 5. Fill in the server section of .env, then start
docker compose pull && docker compose up -d --no-build
```

To update, run the last line again.

If the package is private, run `docker login ghcr.io` first, using a GitHub token with the `read:packages` scope. Or make the package public under your GitHub profile → Packages → Package settings.

The app listens on `127.0.0.1:3010` (set `SERVER_PORT` to change it). Put your authenticating proxy in front of it and set `ORIGIN` to the public URL, for example `https://server.example.com`.

### Verify the Cloudflare Access token

Recommended when Cloudflare Access is your proxy. Without it, anything that can reach port 3010 (another user or process on the server, or a tunnel rule without an Access policy) gets a shell. Add both values to the server's `.env`:

```sh
CF_ACCESS_TEAM_DOMAIN=yourteam.cloudflareaccess.com   # the domain of your Access login page
CF_ACCESS_AUD=...   # Zero Trust → Access → Applications → your app → Application Audience (AUD) Tag
```

Then every request needs a token signed by Cloudflare for this application, including requests from `localhost`, so leave both unset for local development. Rejections are logged in `docker compose logs server`.

## Troubleshooting

- **`ORIGIN` must match the URL in the browser.** Locally that's `http://localhost:3010`, not 127.0.0.1. Otherwise the power buttons and the terminal are rejected. Requests for any hostname other than `ORIGIN`'s or a loopback one get a 403, which blocks DNS rebinding.
- **"Could not reach the server over SSH":** check the output of `bun run dev` or `docker compose logs server`.
  - `ECONNREFUSED` or a timeout: wrong host or port, or a firewall is blocking port 22 from Docker.
  - `All configured authentication methods failed`: the key isn't in the user's `~/.ssh/authorized_keys`.
  - `Encrypted private OpenSSH key detected`: set `SSH_KEY_PASSPHRASE`.
  - `host key mismatch`: `SSH_HOST_KEY_SHA256` must be the ed25519 fingerprint from step 2.
- **GPU busy % missing on Intel:** the driver doesn't expose RC6 residency, so the bar shows the current clock speed instead.
- **Disk temperatures missing:** test the exact command the panel runs, e.g. `sudo -n /usr/sbin/smartctl --json=c -n standby -A -l scttempsts /dev/sda`. A password prompt or "not allowed" means the sudoers rule doesn't match. Disk temps refresh every 30s; spun-down SATA disks show "Spun down" and aren't woken. eMMC and software RAID devices (md) have no temperature and aren't listed.
- **"Content Security Policy" errors in the browser console:** the app only runs its own scripts, so anything your proxy injects (Cloudflare Web Analytics or Rocket Loader, for example) is blocked. Turn that feature off for this hostname.
- **If your proxy runs in Docker:** remove `ports:` from `compose.yaml` and put both containers on a shared network.
