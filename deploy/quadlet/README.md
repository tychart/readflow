# Quadlet units

Podman's systemd generator turns these files into services, so a single host can
run ReadFlow without compose. Everything here is **rootless**: user units, a
private container network, and named volumes that Podman labels for SELinux.

```bash
# 1. Put this checkout where the units expect it (~/readflow).
mkdir -p ~/.config/containers/systemd ~/.config/readflow

# 2. Install and verify the four pinned audio.cpp model packages. The Quadlet
#    mounts this checkout's data/audio-cpp-models directory and the checked-in
#    deploy/audio-cpp/server.json model registry read-only.
make install-models

# 3. Install the units (including the network).
cp deploy/quadlet/*.container deploy/quadlet/*.network \
   deploy/quadlet/*.service deploy/quadlet/*.timer \
   ~/.config/containers/systemd/

# 4. Operator-owned secrets (mode 0600). `readflow-pg`, `readflow-api`, and
#    `readflow-audio-cpp` are resolved by container DNS on the private network.
cat > ~/.config/readflow/readflow.env <<'ENV'
POSTGRES_USER=readflow
POSTGRES_PASSWORD=change-me
POSTGRES_DB=readflow
DATABASE_URL=postgresql+psycopg://readflow:change-me@readflow-pg:5432/readflow
READFLOW_COOKIE_SECURE=auto
BACKUP_DIR=/home/you/readflow/backups
BACKUP_RETENTION=14
ENV
chmod 600 ~/.config/readflow/readflow.env

# 5. Start it.
systemctl --user daemon-reload
systemctl --user enable --now readflow-pg.service readflow-audio-cpp.service \
  readflow-api.service readflow-web.service
systemctl --user enable --now readflow-backup.timer
```

Notes:

- **`DATABASE_URL` must use `readflow-pg`, not `127.0.0.1`.** The API runs in its
  own network namespace, so loopback there is the API container itself. All four
  units join `readflow.network`, which is what makes the service names resolve.
- audio.cpp is private and unpublished. The API reaches it at
  `http://readflow-audio-cpp:8080`; browsers reach only the web service.
- The API runs its migrations on start (`server/docker-entrypoint.sh`), so the
  first boot creates the schema. Create the first account at `/setup`.
- `readflow-pg` publishes no port. Only `readflow-api` reaches the database; add
  `PublishPort=127.0.0.1:5432:5432` to the pg unit if you want host `psql`.
- `readflow-api` publishes only to loopback; `readflow-web` is the public entry
  point (change its `PublishPort` to expose it on the LAN, e.g. `0.0.0.0:8080:80`).
- **Do not create a repo-root `.env` for a quadlet install.** `scripts/backup.sh`
  sources `$ROOT/.env` when it exists, and that would silently override the
  `readflow.env` values the units were started with. Keep quadlet configuration
  in `~/.config/readflow/readflow.env` only.
- The audio.cpp GPU device line requires the NVIDIA Container Toolkit **and** a
  fresh CDI spec (`sudo nvidia-ctk cdi generate --output=/etc/cdi/nvidia.yaml`).
  On a CPU-only host, use `compose.cpu.yml` or adapt the audio.cpp unit to the
  pinned CPU image/backend and remove `AddDevice`.
- The units install as *user* services (`WantedBy=default.target`). Enable
  lingering (`loginctl enable-linger $USER`) if the stack must start at boot
  without an interactive login.
- `readflow-backup.service` uses `scripts/backup.sh --compose`, which dumps
  through the running `readflow-pg` container with `podman exec`, so no host
  `pg_dump` is needed. Set `WorkingDirectory`/`ExecStart` if the checkout is not
  at `~/readflow`.
- Restore with `pg_restore --clean --if-exists -d readflow <file>.dump` against a
  scratch database first if you are unsure.
