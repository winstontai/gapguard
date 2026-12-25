# Hosting Gap Guard

This is for running one copy that several people sign in to over the internet. For yourself, on your own
computer, you don't need any of it: `npm run dev` works without accounts, as described in the README.

On a hosted copy every hedge is simulated. It refuses to start in `mainnet-live` or with a wallet key, because
one key must never trade for other people.

## What it needs

- A host that runs a Docker image all the time. One that sleeps when idle stops watching prices.
- A disk that survives restarts, mounted at `/data`. Everything is in there: the database and its backups.
- **One** running copy. The database is a single file, and a second copy on the same disk refuses to start.
- An https address.
- About 512 MB of memory.

## Settings

| Setting | Value |
| --- | --- |
| `PUBLIC_URL` | The address people open, like `https://gapguard.example.com` |
| `ENCRYPTION_KEY` | Run `openssl rand -base64 32` and use what it prints |
| `RUN_MODE` | `mainnet-dry-run` |
| `SOLANA_RPC_URL`, `SOLANA_WS_URL` | `https://api.mainnet-beta.solana.com`, `wss://api.mainnet-beta.solana.com` |
| `MAX_USD_PER_HEDGE`, `MAX_DAILY_USD` | The limits a new account starts with, like `100` and `500` |
| `MIN_SECONDS_BETWEEN_HEDGES` | `30` |
| `TRUSTED_PROXIES` | See "Check the visitor address" |

`HOSTED=true` and the database path are already set in the image. Everything else in `.env.example` is optional.

**Keep a copy of `ENCRYPTION_KEY` away from the server**, in a password manager for example. Broker sign-ins and
two-factor keys are stored encrypted with it, so a stolen database or backup is no use without it, and neither is
yours if you lose it.

## On your own server

With Docker installed, and your domain's DNS pointing at the server:

```bash
cp .env.example .env    # then fill in the settings above
docker compose --env-file .env -f deploy/docker-compose.yml up -d --build
```

Caddy gets the https certificate by itself. Ports 80 and 443 have to be open. In the commands below, put
`docker compose --env-file .env -f deploy/docker-compose.yml exec gapguard` in front.

## On a host such as Render

1. Create a web service from this repository. It finds the `Dockerfile`.
2. Choose a paid instance, since free ones have no disk and go to sleep. Add a disk mounted at `/data`.
3. Add the settings above. Leave `WEB_PORT` out: the host picks the port.
4. Set the health check path to `/livez`.
5. Run the commands below in the service's Shell page.

With a disk attached, an update stops the old version before starting the new one, so expect a few seconds offline.

## First sign-in

```bash
gapguard owner you@example.com   # prints a link to set your password
gapguard invite                  # after setting up the monitor below: a link that lets one other person create an account
```

Gap Guard doesn't send email, so you pass these links on yourself. Each works once. Turn on two-factor sign-in for
your own account first, under **Account**.

Telegram chats linked on a hosted copy can stop hedging and lower limits, but resuming, raising limits and automatic mode
need the dashboard, because a chat can't ask for a password.

`gapguard help` lists the rest: `users`, `reset-link`, `reset-2fa`, `disable`, `enable`, `backup`, `restore` and
`rotate-key`. To let anyone sign up without an invite, set `SIGNUP=open`; to let nobody, `closed`.

## Set up an outside monitor

**Do this before you invite anyone.** Gap Guard can't report that it is down or frozen, so something outside its host has to.
Have a monitoring service on another host open `https://<your address>/healthz` every few minutes, and message you when
the answer isn't 200 or doesn't come. Then stop the app for a moment to check that the message arrives.

## Check the visitor address

Sign-in attempts are limited per visitor, so Gap Guard has to see visitors' real addresses and not the host's. Each
trusted proxy adds one address to a header, and `TRUSTED_PROXIES` says how many of yours there are. It is `1` for the
setup in `deploy/`. Hosts differ, so check: sign in, and look at `address` in the `signed in` log line.

- It is your own public address: right.
- It is some other address, the same for everyone: raise `TRUSTED_PROXIES` by one and look again.

Don't set it higher than needed. Visitors could then make up their address and get around the limit.

## Moving your data from your own computer

1. Stop Gap Guard on your computer and run `npm run admin -- backup`. It prints where the file is.
2. Copy that file to the server's `/data` folder.
3. Stop the server's copy and run `gapguard restore /data/<file>`, then start it and run `gapguard owner <email>`.

Your stocks, limits and history come along and belong to the owner. Broker sign-ins were encrypted with the key in
your computer's `data/secret.key`. Either connect the broker again, or use that file's contents as `ENCRYPTION_KEY`.

## Backups

A copy of the database is made every day in `/data/backups`, and the last 14 are kept (`BACKUPS_KEPT`). They are on
the same disk, so also use the host's disk snapshots, or copy the folder elsewhere now and then.

To go back to one, stop the app, then with the same disk and settings:

```bash
gapguard restore /data/backups/gapguard-2026-12-25T03-00-00-000Z.sqlite
```

With the setup in `deploy/`, that is `stop gapguard`, then `run --rm gapguard restore <file>`, then `start gapguard`.
The database it replaces is kept beside it. A host whose shell only works while the app runs can't do this from the
shell: set the start command to `gapguard restore <file>` for one start, and then set it back.

Copies from upgrades and restores are deleted after as many days as `BACKUPS_KEPT`, or 14 if that is 0. When someone deletes their account it is
gone from the app at once, and from the backups as they are replaced.

**What is encrypted:** broker sign-ins and two-factor keys. Passwords are hashed. Emails, holdings, limits, alerts and hedge
history are **not** encrypted, in the database or in its backups, so keep the disk and every copy private.

## Updates

Build and start the new version. It upgrades the database by itself, after saving a copy as
`gapguard.sqlite.before-upgrade-<time>`. If an upgrade fails it is undone, and the app doesn't start. To go back to the
older version, restore that copy: an older version can't read a newer database.

## Health

- `GET /livez` is for the host. It answers 503 when the database doesn't work or a background check has been stuck for
  10 minutes, so the host can restart the app.
- `GET /healthz` is for a monitoring tool. It also answers 503 when an outside service, such as the price feed, has been
  down for 10 minutes. The owner's account gets an alert then too.
- If the host freezes the app, nothing is watched meanwhile. Once that adds up to 10 minutes, the owner and every user it
  concerns get an alert. While frozen it can't tell anyone, which is why it needs the outside monitor below.

[operations.md](operations.md) explains each part, the logs, and what to do when something breaks.

## Changing the encryption key

1. Set `ENCRYPTION_KEY_OLD` to the current key and `ENCRYPTION_KEY` to a new one.
2. Stop the app, run `gapguard rotate-key`, and start it again.
3. Remove `ENCRYPTION_KEY_OLD`. Backups made before this still need the old key, so keep it with them.

## Before inviting people

- **Brokers.** Moomoo works for every user. Interactive Brokers and the others need a SnapTrade *Commercial* key
  (`SNAPTRADE_PLAN=commercial`), which is a paid plan. A Personal key only ever works for the owner's account.
- **Data sources.** The free price services are meant for light use. With many users, get your own keys
  (`JUPITER_API_KEY`) and check each service's terms for commercial use.
- **The law.** Running a hedging service for other people can need a licence and terms of use, depending on the country.
  Ask a lawyer before opening it to the public, even while hedges are simulated.
