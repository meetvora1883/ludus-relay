# Ludus Multi-Path Reverse Relay

Run **any** private backend server (with no inbound port forwarding) behind a single public server's `IP:PORT` — supporting multiple servers under custom URL paths (e.g. `http://RELAY_IP:PORT/ludus`, `http://RELAY_IP:PORT/bot2`, or `http://RELAY_IP:PORT/`).

## 1. Deploy Relay (on the server that HAS an open IP & Port)
1. Upload this repo (or set `GIT_ADDRESS` in Pterodactyl) to your public server.
2. Copy `.env.example` to `.env` and set:
   ```env
   HOST=0.0.0.0
   PORT=3517
   RELAY_SECRET=my_super_secret_123
   ```
3. Run `python main.py` (in Pterodactyl, set `PY_FILE=main.py`).
4. Open the Relay Dashboard in your browser:
   - `http://<RELAY_IP>:<RELAY_PORT>/_relay`

## 2. Connect Your Backend Server (e.g. Ludus Notifier on `8e58f859`)
In your backend server's `.env`, add:
```env
RELAY_ENABLED=true
RELAY_URL=ws://<RELAY_IP>:<RELAY_PORT>/_relay/connect
RELAY_SECRET=my_super_secret_123
RELAY_MOUNT_PATH=/ludus
RELAY_NAME=Ludus Main
```
- Use `RELAY_MOUNT_PATH=/` if you want it at the root (`http://<RELAY_IP>:<RELAY_PORT>/`).
- Use `RELAY_MOUNT_PATH=/ludus` (or `/bot2`, `/app3`, etc.) to host **multiple different servers** on the same Relay `IP:PORT`!
