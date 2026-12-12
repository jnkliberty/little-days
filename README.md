# Little Days

A private baby care log for feeds, sleep and diapers. It runs on your own computer, so the records stay with you. Adults in one household sign in on their phones with a shared passcode. New installations store records, timers, photos and audio clips together in SQLite. [Earlier installations](#existing-baby-buddy-installations) keep using Baby Buddy until you choose to move.

<p>
<img src="docs/screenshots/home.png" width="190" alt="Home screen with Feed, Sleep and Diaper cards">
<img src="docs/screenshots/timeline.png" width="190" alt="Timeline of one day">
<img src="docs/screenshots/charts.png" width="190" alt="Charts of seven days">
<img src="docs/screenshots/passcode.png" width="190" alt="Household passcode screen">
</p>

The screenshots show a made-up baby and made-up records.

## What you need

- A computer that stays on: macOS, Linux, or Windows with WSL.
- [Docker](https://docs.docker.com/get-docker/) with the `docker compose` command.
- Python 3.10 or newer (`python3 --version`).
- About 1.5 GB of disk space and 30 minutes.

## Install

```sh
git clone https://github.com/jnkliberty/little-days.git
cd little-days
python3 install.py --dry-run
python3 install.py
```

The preview checks your Docker configuration without writing files. The installer then asks for six details.

| Question | What to type |
| --- | --- |
| App address | Press Enter for `https://localhost`. See [HTTPS](#https) for other devices. |
| Time zone | A name such as `America/Chicago`. Press Enter to use your computer's zone. |
| Each adult | A sign-in name, a role (`owner` or `caregiver`), and an optional name to show on screens. At least one adult must be an owner. A caregiver sees fewer records. |
| Household passcode | 10 or more characters. Every adult types it once on each phone. |
| Child's first name | Shown on the Home screen. |
| Child's birth date | `YYYY-MM-DD`. |

Then it runs these steps in order. It stops at the first failure and tells you which step failed.

1. Create the household and roles in a new database. Only an owner can stop or switch timers.
2. Set the passcode before the app starts.
3. Start the app and Caddy for HTTPS.
4. Sign in as an owner, save the child and check the saved name and birth date.

The installer refuses to replace an existing `.env` file or `data/` folder. It selects `compose.sqlite.yaml` through the `COMPOSE_FILE` line in `.env`. Run the commands below in the same folder.

## Open the app and log a feed

1. Open `https://localhost` in a browser on the same computer. The browser warns about the certificate until you trust it: see [HTTPS](#https).
2. Type the household passcode, then choose your name.
3. On the Home screen, tap the Feed card, choose Bottle, choose Breast milk or Formula, and tap Save.

The new feed appears at the top of the Timeline.

## HTTPS

The app refuses to start without an `https://` address, because the session cookie must be secure. The Compose file runs [Caddy](https://caddyserver.com/) in front of the app to make the certificate.

**On this computer (tested).** The address `https://localhost` works as installed. Caddy makes its own certificate authority. To make your browser trust it, copy its root certificate out and add it to your system's trusted certificates:

```sh
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt caddy-root.crt
```

With that file you can check the HTTPS path: `curl --cacert caddy-root.crt https://localhost/api/health` prints `{"status":"ok"}`.

**On phones in your home (not tested here).** Answer the install question with a host name or address your phones can reach, change `LITTLE_DAYS_BIND=127.0.0.1` to `LITTLE_DAYS_BIND=0.0.0.0` in `.env`, run `docker compose up -d`, and install `caddy-root.crt` on each phone.

**On the internet (not tested here).** Use a host name you own, point its DNS at this computer, open port 443, answer the install question with `https://your.host.name`, change `LITTLE_DAYS_BIND=127.0.0.1` to `LITTLE_DAYS_BIND=0.0.0.0` in `.env`, and run `docker compose up -d`. Caddy then gets a Let's Encrypt certificate by itself.

If you use another port in the address (`https://localhost:8443`), the install writes it to `.env` and Compose publishes that port.

## Try it with made-up records

To see the app with a week of invented records, install with the sample answers and load the sample:

```sh
python3 install.py < sample/answers.txt
echo "sample-passcode-2026" | python3 sample/load_sample.py --origin https://localhost:8443 --username river --cafile caddy-root.crt
```

Copy `caddy-root.crt` first (see [HTTPS](#https)). Use the sample only on a throwaway install: it adds about 150 records.

## Everyday use

| Task | Command |
| --- | --- |
| Stop the app | `docker compose stop` |
| Start it again | `docker compose up -d` |
| Reset the passcode (ends every sign-in) | `./reset-passcode.sh` |
| Back up | `docker compose stop`, then copy the `data/` folder and `.env` somewhere private, then `docker compose up -d` |
| Update | `git pull`, `docker compose build gateway`, `docker compose up -d` |
| Restore | Stop the app. Restore the saved `data/` and `.env` into a **new** checkout of the same version. Run `docker compose up -d --build` there and check your records. |

Keep the backup private. It contains the household, session data, pictures, any saved clips and any configured provider keys. Close the app before copying the folder so the latest changes are included. Keep the original until the restored version has passed your checks.

## Existing Baby Buddy installations

A normal update leaves the old configuration in place. Keep using `docker compose` with the existing `.env` and `data/`. Do not run the installer again. If another program writes to Baby Buddy, keep the existing setup.

Migration preserves each account's existing permissions, including any limits on timer controls. The new project is named `little-days-sqlite`. Remove any old `COMPOSE_PROJECT_NAME` override from the **new** checkout and shell. Caddy creates a separate certificate authority for local HTTPS. Follow [HTTPS](#https) again to trust the new root on each phone.

### Optional move to SQLite

1. Stop the old app with `docker compose stop`. Back up `.env` and the entire `data/` folder in a private location. Keep writes paused. In a separate private folder named `source/`, copy `data/babybuddy/` as `babybuddy-config/` and `data/gateway/` as `gateway-data/`.
2. In a second checkout with no existing data, copy the saved `.env` and set `COMPOSE_FILE=compose.sqlite.yaml`. Keep the same time zone. Create an empty `data/gateway/` folder accessible only to the account that runs the app. Keep the source outside this checkout.
3. Run these commands in the second checkout. Replace the source path and example time zone with your own.

```sh
python3 deploy/import_sqlite.py --source ../source --destination data/gateway/little-days.sqlite --dry-run
python3 deploy/import_sqlite.py --source ../source --destination data/gateway/little-days.sqlite --apply
python3 deploy/import_sqlite.py --source ../source --destination data/gateway/little-days.sqlite --apply
python3 deploy/reconcile_sqlite.py --source ../source --database data/gateway/little-days.sqlite --zone America/Chicago --dry-run
```

The second import compares the existing file without replacing it. Reconciliation checks original IDs, timestamps, who saved each record, units, media and days beginning at midnight and 7 AM. **Stop on any error or difference.** Keep journal files intact. Never remove them to make a check pass.

4. After a `PASS` result, run `docker compose config --services`. Expect only `gateway` and `caddy`. Start the new app with `docker compose up -d --build`. Check sign-in, recent records, timers and media before resuming care logging.
5. Keep the old services stopped. If a check fails before any new write, stop the new app and restart the original from its original folder. After any new write, preserve the new database and reconcile the changes before switching back.

## Crying

Tap **Crying** on Home to compare feed, sleep and diaper gaps against recent days, open a care form in one tap, and log later what stopped the cry. Optional 10-second audio recording stays off until an adult turns it on in Settings. Recorded clips stay on your own computer in `data/`, stop at 400 clips, never leave the install, and can be deleted one by one or cleared together in Settings.

## Phone alerts (optional)

Little Days can send locked-screen web push alerts for saved reminders, medicine next doses, next nap windows, and next feed windows. Alert text uses general words only (no baby name, no medicine name) and is encrypted before leaving your computer. To enable alerts, add a `mailto:` or public `https:` contact address to `.env` and run `docker compose up -d`:

```
LITTLE_DAYS_PUSH_CONTACT=https://your-site.example/contact
```

On iPhone (iOS 16.4 or newer), add Little Days to the Home Screen first, open it from the Home Screen, and tap **Turn on alerts** in Settings.

## Ask AI (on when you add your own key)

AI uses your own API key and your own credits. Until you add a key, the app has no daily development cards and no Chat, and it makes no call to any AI provider. The one exception is an OpenAI-compatible server on the same computer (`localhost`), which needs no key. Add the settings to `.env` and run `docker compose up -d`.

Anthropic (the default provider):

```
LITTLE_DAYS_AI_API_KEY=<your Anthropic key>
```

The model is `claude-haiku-5-5` unless you set `LITTLE_DAYS_AI_MODEL`. An older `.env` with `LITTLE_DAYS_ANTHROPIC_API_KEY` still works.

Any OpenAI-compatible API (OpenAI, OpenRouter, Gemini, Ollama, LM Studio):

```
LITTLE_DAYS_AI_PROVIDER=openai
LITTLE_DAYS_AI_BASE_URL=https://api.openai.com/v1
LITTLE_DAYS_AI_MODEL=<model name>
LITTLE_DAYS_AI_API_KEY=<your key>
```

For OpenRouter, set `LITTLE_DAYS_AI_BASE_URL=https://openrouter.ai/api/v1`. For Ollama on the same computer, set `LITTLE_DAYS_AI_BASE_URL=http://localhost:11434/v1` and leave out the key. With this provider you must set the model, and the model must support structured outputs (`json_schema`). Model names such as `openai/gpt-4o-mini` are accepted. A key can be left out only for `localhost`, `127.0.0.1` or `::1`. Inside Docker, `localhost` is the gateway container, so a server on the host needs its own address and a key.

Daily development cards need Anthropic web search. With the `openai` provider, Chat works and the daily development cards stay off.

To keep AI off with a key in `.env`, add `LITTLE_DAYS_AI_ENABLED=false`.

Upgrading from a version where AI was off by default: if your `.env` has a key, AI turns on after the upgrade and uses your credits, unless `.env` says `LITTLE_DAYS_AI_ENABLED=false`. An empty `LITTLE_DAYS_AI_ENABLED=` line no longer keeps it off. To keep AI off, set `LITTLE_DAYS_AI_ENABLED=false` before you upgrade.

The app reads only the `LITTLE_DAYS_AI_*` settings and `LITTLE_DAYS_ANTHROPIC_API_KEY`. A standard `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` in your shell is never used. Questions and the last seven days of records go to the provider you choose, so read its data terms first. The whole install may ask 20 questions a day. To show or change that limit (0 means no limit):

```sh
docker compose exec -T gateway node server/ai-limit.ts
docker compose exec -T gateway node server/ai-limit.ts 30
```

Chat shows a short medical notice. The app does not give medical advice.

## If something goes wrong

- **"This folder already has an install."** The installer keeps the existing data intact. Use a new folder for a fresh installation.
- **"This Docker project already has containers."** The installer found another SQLite installation, even if you stopped it. To retire a test installation, run `docker compose down` in its original folder. Keep that folder for recovery.
- **Build interrupted.** The installer writes no household files until the image builds. Fix the build error and run the installer again.
- **Stopped during setup.** The data folder may contain a partially initialized database. Keep the folder intact. If the app started, stop it with `docker compose down` from that folder. This keeps the data. Use a new folder for a fresh attempt.
- **Port already in use.** Choose another port in the address, such as `https://localhost:8443`.
- **Locked out of the passcode screen.** Wait 15 minutes, or run `docker compose restart gateway` to clear the lockout without ending active sign-ins. Run `./reset-passcode.sh` only if you forgot the passcode and want to replace it (that ends every sign-in).

## Develop

To work on the code, clone the repository you are reading. Use Node 24 to 26 and Python with pytest. Run from the repository root.

```sh
(cd runtime && npm test)                                # server tests, Node 24 to 26
python3 -m pytest -q deploy                            # setup and data migration
python3 runtime/test/phone-handoff.py                  # same WebKit check as CI, requires Playwright and OpenSSL
```

Where the code is:

| Path | What it does |
| --- | --- |
| `runtime/server/main.ts` | Starts the Node gateway. |
| `runtime/server/router.ts` | Maps each API route to its handler. |
| `runtime/web/app.js` | The phone app: screens, forms and actions. |
| `runtime/web/transport.js` | Every browser request to the gateway. |
| `runtime/test/` | Server tests and the browser checks (`browser-checks.py`) with made-up data. |
| `deploy/` | Import, reconciliation and tools for older installations. |

## License

MIT, see [LICENSE](LICENSE). Third-party notices are in [NOTICE](NOTICE). Report a security problem as [SECURITY.md](SECURITY.md) describes.
