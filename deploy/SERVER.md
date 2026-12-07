# How clip.gltools.pro is actually wired

`README.md` beside this describes the simple case: the app as static files on
Nginx, no backend. That is still true of the app *itself* — but it is no longer
the whole of this deployment, because saved projects now sync and share, and
that needs something running.

This file is the wiring. Every config it mentions lives in this folder, so a
rebuilt machine needs the repo and nothing remembered.

## The parts

```
          clip.gltools.pro  (Caddy, :443)
                   │
      ┌────────────┴─────────────┐
      │                          │
  /api/*                    everything else
      │                          │
  clip-sync                 /var/www/clip.gltools.pro
  127.0.0.1:8788            (the built `out/`)
      │
  /var/lib/clip-sync/clip-sync.db
      │
  /var/backups/clip-sync/   (daily, verified)
```

| | |
|---|---|
| Web server | **Caddy**, not Nginx. It holds :80 and :443 and gets its own certificate |
| App | static files from `npm run build` → `out/`, served from `/var/www/clip.gltools.pro` |
| Sync service | `server/sync.js` under pm2 as `clip-sync`, loopback only on :8788 |
| Database | `/var/lib/clip-sync/clip-sync.db` — **outside the checkout, on purpose** |
| Backups | `/var/backups/clip-sync`, daily at 03:17, 30 kept |

## Files here, and where each one goes

| File | Goes | How |
|---|---|---|
| `clip-sync.config.cjs` | stays here | `pm2 start deploy/clip-sync.config.cjs` — pm2 runs *this* file |
| `clip.caddy` | `/etc/caddy/Caddyfile` | paste the block in beside the other sites |
| `clip-sync-backup.cron` | `/etc/cron.d/clip-sync-backup` | `cp`, then `chmod 644` |

## Setting it up from nothing

```bash
git clone <this repo> ~/clipboard-extractor && cd ~/clipboard-extractor
npm ci && npm run build          # exits 1 on a Next advisory notice; check out/ exists

sudo mkdir -p /var/www/clip.gltools.pro
sudo cp -a out/. /var/www/clip.gltools.pro/
sudo chown -R root:caddy /var/www/clip.gltools.pro && sudo chmod -R a+rX /var/www/clip.gltools.pro

sudo mkdir -p /var/lib/clip-sync
pm2 start deploy/clip-sync.config.cjs && pm2 save

sudo cp deploy/clip-sync-backup.cron /etc/cron.d/clip-sync-backup
sudo chmod 644 /etc/cron.d/clip-sync-backup

# paste deploy/clip.caddy into /etc/caddy/Caddyfile, then:
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl restart caddy
```

## Three things that will bite

**Caddy 2.6.2 panics on reload.** `systemctl reload caddy` takes the process
down and leaves it down — it is what put gltools.pro off the air once. Use
`systemctl restart caddy`, which costs about a second across every site this
Caddy serves. Ubuntu ships no newer Caddy, so this does not get fixed from the
distro.

**`npm run build` exits 1 while succeeding.** Next.js 16.4.3 prints a security
advisory notice that sets a non-zero exit *after* a complete build. Check that
`out/` is fresh rather than trusting the exit code, or an `&&`-chained deploy
stops on a build that worked.

**Deploys are additive.** `cp -a out/. /var/www/...` overwrites but leaves old
content-hashed chunks behind. They are unreachable and harmless, but they make
"is my fix actually live?" much harder to answer — clear the directory first if
that matters more than not breaking anyone mid-load.

## What is NOT in this repo

**The database.** `/var/lib/clip-sync/clip-sync.db` is the only copy of
anything saved from a browser that later clears its storage. It is outside the
checkout so a rebuild cannot delete it, which also means nothing here backs it
up.

**The backups.** `/var/backups/clip-sync`, on the same disk as the database.
They cover a bad migration, a mistaken delete and corruption. They do not cover
losing the disk. Copying them off the machine is still to do.

**Workspace keys and share secrets.** Deliberately — the server stores only
their hashes, and keys live in each browser. There is no list of them anywhere,
including here. A lost workspace key cannot be recovered from this machine.

## Checking it is up

```bash
curl -s https://clip.gltools.pro/api/health      # the sync service, through Caddy
pm2 describe clip-sync | grep -E 'status|script path'
node server/backup.js --verify                   # opens the newest backup and checks it
tail -3 /var/log/clip-sync-backup.log
```
