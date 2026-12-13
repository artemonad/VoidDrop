# VoidDrop web deployments

Push a reviewed commit to `main` on GitHub. Work on feature branches does not deploy.
The Windows desktop release remains separate. The Deploy VoidDrop workflow tests the API,
builds the WASM worker and runs the web tests with a local server before publishing.

Only the publish job can write to Git. It creates a commit on `web-release` with
the tested main commit as its first parent and the previous release as its second parent.
This branch holds public frontend assets and the backend sources. Never push to it manually.
Restrict write access to both branches and review changes to workflows.

The VPS polls every two minutes. It checks the source revision and file list and waits
for idle signaling before switching. The worker uses local copies of the deployment scripts,
Dockerfile and Docker ignore rules. To update these files, review them on the server and
install them separately. Only the backend service is recreated. The deployment checks
health, WebSocket signaling, TURN credentials, room isolation and the HTTPS assets.
On activation failure it restores the previous image, configuration and frontend.
Verify the active revision at https://voiddrop.ru/_app/version.json.

## Server setup and recovery

This installation expects the existing VoidDrop Compose project with its custom edge
proxy. Keep all server secrets and Compose configuration on the VPS. In a root-owned
`/opt/voiddrop/auto` directory (mode 0700) create a `live` symlink to the active project.
Install reviewed copies of `poll.sh`, `deploy.sh`, `check-turn.py`, `backend/Dockerfile`
and `backend/.dockerignore` there. Install both unit files under `/etc/systemd/system`.
Run `systemctl daemon-reload` and `systemctl enable --now voiddrop-deploy.timer`.

Check `journalctl -u voiddrop-deploy.service` for the result and backup location.
A busy server retries automatically. For other activation failures, correct the cause
and rerun the workflow for the current main commit. To roll back a completed deployment,
revert the change on main and push. To pause updates, stop the timer and check whether
a deployment is already running. Review disk usage and backups periodically.
