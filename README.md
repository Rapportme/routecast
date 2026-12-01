# Routecast

In-bus screens that announce the next stop and play route-targeted ads.

| Part | Where it runs | Folder |
| --- | --- | --- |
| Website | https://routecast.in | `website/` (static HTML) |
| Dashboard | https://app.routecast.in | `dashboard/` (React, built to `dashboard/dist`) |
| Backend (API, database, ad files) | same server, port 8090 behind HTTPS | `backend/` (Node 22, built-in SQLite) |
| Bus player | https://app.routecast.in/player/ | `player/` (web app, works offline) |
| Android app for bus screens | on each TV / bus display | `android/` (built by GitHub Actions) |
| Server install | Contabo box | `deploy/install.sh` |

## Go live

### 1. DNS at GoDaddy (routecast.in → DNS → Manage)

| Type | Name | Value |
| --- | --- | --- |
| A | @ | *server IP* |
| A | www | *server IP* |
| A | app | *server IP* |

Delete GoDaddy's default "Parked" A record for @ if there is one.

### 2. Install on the server

Copy the release to the server and run the installer:

```bash
scp routecast-release.tar.gz root@SERVER_IP:/root/
ssh root@SERVER_IP
mkdir -p /root/routecast && tar -xzf routecast-release.tar.gz -C /root/routecast
cd /root/routecast && sudo bash deploy/install.sh
```

It installs Node 22, the app service, HTTPS (Caddy, or Nginx + certbot if Nginx already runs there),
nightly backups to `/var/backups/routecast`, and asks for your first dashboard login.
Run the same command with a newer release to update. Data and settings are kept.

### 3. Email (Zoho Mail, free plan)

1. Sign up at zoho.in/mail with routecast.in, verify the domain with the TXT record Zoho gives you.
2. Add at GoDaddy: MX `@` → `mx.zoho.in` (10), `mx2.zoho.in` (20), `mx3.zoho.in` (50);
   TXT `@` → `v=spf1 include:zoho.in ~all`; plus the DKIM TXT record from Zoho.
3. Create `hello@routecast.in`.
4. Optional, for enquiry emails: put the mailbox login in `/etc/routecast.env` (`SMTP_USER`, `SMTP_PASS`, use a Zoho
   app password) and `systemctl restart routecast`. If Zoho's free plan blocks SMTP, leave these blank —
   enquiries still appear in the dashboard under Enquiries.

### 4. Set up the network in the dashboard

1. Routes & stops → add a route, click the map to place each stop, add Malayalam names.
   On the road: open `https://app.routecast.in/capture/` on a phone, log in, pick the route and tap
   **Save stop here** at each stop. It uses the phone's GPS and keeps stops on the phone if signal drops.
2. Buses & screens → add each bus, pick its route, add a screen. Note the screen key.
3. House ads → upload your "Advertise on this route" ad.
4. Advertisers → add, upload their ad, create a booking (premium ₹2,000 / standard ₹500 per bus per month).

### Bus GPS from Trackntraces

The screens take the bus position from the bus's GPS tracker in Trackntraces.

1. In Trackntraces, make one login that owns only the Routecast bus trackers, and copy its API hash.
2. On the server, edit `/etc/routecast.env`: set `TNT_API_URL` to `https://ivms.trackntraces.com/api/get_devices`
   and `TNT_API_HASH` to that hash, then `systemctl restart routecast`.
3. Open `https://app.routecast.in/tracker/`: check the feed says "Working", then pick the tracker for each bus.
4. To make stops: drive the route once, then use "Make stops from a trip" on the same page.

Set the trackers to report every 3 to 5 seconds while moving, or announcements will run late.
If the tracker goes quiet for 15 seconds, a screen falls back to its own GPS (USB or built-in) when it has one.

### 5. Bus screens

1. Download the APK from GitHub → Releases (built automatically on each push).
2. On the TV: allow "install unknown apps", install the APK.
3. Settings → Apps → Default apps → Home → **Routecast** (so it opens on every power-up).
4. Plug in the USB GPS. Open Routecast, allow location and USB access, enter the screen key.
5. Five quick taps on the screen show the status overlay (GPS, ads cached, last report).

Test any time in a browser: `https://app.routecast.in/player/?key=SCREEN_KEY&sim=1` simulates a drive.

## Develop locally

```bash
cd backend && npm install && node --no-warnings src/server.js create-admin you@x.com "You" password123
WEBSITE_DIR=../website node --no-warnings src/server.js      # http://127.0.0.1:8090
cd dashboard && npm install && npm run dev                    # http://localhost:5173 (proxies /api)
```
