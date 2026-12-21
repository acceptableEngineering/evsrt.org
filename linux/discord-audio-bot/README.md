# discord-audio-bot

Runs SDR receivers and streams each one into a Discord voice channel, continuously, one way.
One Discord server, any number of receiver → channel mappings, all from one YAML config.
Headless: Debian 13 (trixie) under systemd, no desktop, no UI.

Each mapping is an SDR (Airspy Mini) that the bot runs itself through `receiver.py`
(FM / AM / SSB / CW). Anyone in the voice channel's text chat can retune it with
`/scanner freq 146.52` or `/scanner mode ssb`. See [Receiver](#receiver).

- **DAVE (Discord's voice E2EE) is supported** through `@discordjs/voice` 0.19.2, which ships
  `@snazzah/davey` and enables DAVE by default. Nothing to configure.
- ffmpeg encodes Opus directly, so there's no native Opus module to build.
- Self-healing: rejoins voice after drops, restarts the receiver if the SDR stalls or exits,
  drops audio rather than drifting behind live (`max_latency_ms`), and systemd restarts the
  whole service if it dies.

## One bot per channel

A Discord bot can only be in **one voice channel per server**. So each mapping needs its own bot
application and token. The program runs them all; you just make N bots.

## Setup

Debian 13 (trixie), headless, any machine with a USB port. x86 is comfortable at 3 MS/s; a
Raspberry Pi 4/5 should keep up, a Pi 3 likely won't (watch for `SDR overflow` in the log).

1. **Discord side**: make one bot per mapping and invite it. See
   [Discord setup](#discord-setup-once-per-mapping) below.

2. **Free the SDR**: plug in the Airspy. Nothing else on the box may use it (no SDRTrunk,
   no rtl_tcp-style servers); only one program can hold an SDR.

3. **Get the code** into `/opt` (the service can't read home directories):
   ```sh
   sudo apt-get install -y git
   sudo git clone https://github.com/acceptableEngineering/evsrt.org.git /opt/evsrt.org
   cd /opt/evsrt.org/linux/discord-audio-bot
   ```

4. **Install**: `sudo ./install.sh`. It installs ffmpeg, Python with numpy/scipy, SoapySDR
   with the Airspy driver, and Node.js 24 from NodeSource (Debian's own Node is too old). It
   also creates the `discord-audio-bot` service user and a udev rule that keeps the Airspy from
   USB power-saving. The first run stops after creating `config.yaml` and `.env` from the
   examples.

5. **Configure**:
   ```sh
   sudo nano config.yaml     # server ID, and per mapping: channel ID, token_env, receiver
   sudo nano .env            # one bot token per mapping
   ```

6. **Install again**: `sudo ./install.sh`. This time it checks the SDR is visible, installs
   the systemd service, and starts it. Each mapping should log `logged in as …` then
   `streaming receiver -> #<channel>`, and the bot appears in its voice channel.

**Running it:**

| do                     | command                                                     |
|------------------------|-------------------------------------------------------------|
| follow the log         | `journalctl -u discord-audio-bot -f`                       |
| status                 | `systemctl status discord-audio-bot`                       |
| restart (after config) | `sudo systemctl restart discord-audio-bot`                 |
| stop / start           | `sudo systemctl stop discord-audio-bot` / `start`           |
| update                 | `cd /opt/evsrt.org && sudo git pull && sudo linux/discord-audio-bot/install.sh` |

It starts at boot (after the network is up) and restarts 10 s after any crash, forever.
Logs go to journald.

To try it in the foreground instead, stop the service first (it holds the SDR):
`sudo systemctl stop discord-audio-bot && sudo -u discord-audio-bot node bot.js`, then Ctrl+C.

## Discord setup (once per mapping)

You need **Manage Server** on the target server to add bots. Repeat steps 1–4 for every
receiver → channel mapping; each mapping gets its own bot.

1. **Create the application**
   - Go to <https://discord.com/developers/applications> → **New Application**.
   - Name it after what it carries (this becomes the bot's name in the voice channel; you can
     change it later). Accept the terms → **Create**.
   - Optional: set an app icon on **General Information**; it becomes the bot's avatar.

2. **Get the bot token**
   - Left menu → **Bot** → **Reset Token** → confirm (and 2FA if asked) → **Copy**.
   - Paste it into `.env` on the Linux box under a name of your choosing, e.g.
     `BOT_CHANNEL_1=...`, and use that same name as the mapping's `token_env` in `config.yaml`.
   - The token is shown **once**. Lost it or leaked it? **Reset Token** again and update `.env`.
     Never commit `.env` or paste the token anywhere else.
   - Leave all **Privileged Gateway Intents** off; the bot doesn't need them.

3. **Make it private** (so nobody else can add it to their server)
   - Left menu → **Installation** → **Install Link** → **None** → Save.
   - Left menu → **Bot** → turn **Public Bot** off → Save.

4. **Invite it to your server**
   - Left menu → **OAuth2** → **OAuth2 URL Generator**.
   - Scopes: tick **bot** and **applications.commands** (that's what lets it add the
     `/scanner` command). Any other scope makes it demand a Redirect URI.
   - Bot Permissions: tick **View Channels**, **Connect**, **Speak**. Nothing else is needed.
   - Integration type: **Guild Install**.
   - Copy the generated URL at the bottom, open it in a browser, pick your server →
     **Continue** → **Authorize**.

5. **Check channel permissions** (in the Discord app, once per voice channel)
   - Public voice channel: nothing to do; the permissions from the invite apply.
   - Private channel, or a server whose roles deny Connect/Speak: channel → **Edit Channel** →
     **Permissions** → add the bot (or a role you give all the audio bots) and allow
     **View Channel**, **Connect**, **Speak**.
   - Channel with a **user limit**: the bot counts toward it. Raise the limit, or the bot
     can't join once the channel is full.

6. **Copy the IDs for `config.yaml`**
   - Discord app → **User Settings** → **Advanced** → turn on **Developer Mode**.
   - Right-click the server icon → **Copy Server ID** → `guild_id`.
   - Right-click each voice channel → **Copy Channel ID** → that mapping's `channel_id`.
   - Keep IDs in quotes in the YAML.

When it's running, each bot sits in its channel showing as deafened (it never listens) and
lights up when audio comes through. Listeners join the channel as normal; DAVE encryption is
negotiated automatically.

## Receiver

Each mapping runs an SDR directly, with no SDR program or GUI involved:

```
Airspy Mini -> receiver.py (SoapySDR -> tune -> filter -> squelch -> FM/AM/SSB demod -> 24 kHz PCM)
            -> ffmpeg (Opus) -> the voice channel
```

People in the voice channel's text chat control it. Every voice channel has a built-in text
chat (the speech-bubble icon), and the bot takes commands **only there**; anywhere else it
answers "use this in #channel". There's no locking: the last command wins. Changes are posted
publicly, so everyone sees who retuned it. Help and status reply only to whoever asked.

It's one command, `/scanner`, followed by free text. (One command rather than `/freq` etc., so
it can't collide with other bots' commands. Discord can't run a bare command that has
sub-commands, so the text after `/scanner` is parsed by the bot; it autocompletes as you type.)

| type                              | does                                                                 |
|-----------------------------------|----------------------------------------------------------------------|
| `/scanner` or `/scanner help`     | help: commands, presets, allowed bands, current setting              |
| `/scanner freq 146.52 [mode]`     | tune; must be inside `bands_mhz`. Shortcut: `/scanner 146.52 [mode]` |
| `/scanner mode <mode>`            | `fm`, `am`, `ssb`, `usb`, `lsb`, `cw` (`ssb` = LSB below 10 MHz, USB above; `cw` = tune to the carrier, 500 Hz filter, 700 Hz tone) |
| `/scanner squelch -66`            | threshold in dB; `off` = always open                                 |
| `/scanner gain 15`                | SDR gain in dB (Airspy 0..45)                                        |
| `/scanner preset <name>`          | jump to a config preset. Shortcut: `/scanner <name>`                 |
| `/scanner status`                 | frequency, mode, squelch, gain, live signal level, open/squelched    |
| `/scanner reset`                  | back to the config's default                                         |

Short forms work too: `f` = freq, `m` = mode, `sq` = squelch, `g` = gain, `p` = preset,
`st` = status.

Input is forgiving: `146.45`, `146.450`, `146.45 MHz`, `146450` (kHz) and `146450000` (Hz) are
all the same frequency; `fm`, `FM`, `F.M.`, `nfm` are all FM; `-66`, `-66 dB`, `66` are all
-66 dB squelch; preset names ignore case. Anything it can't read gets a reply only the sender
sees, with an example.

**Squelch level.** `/scanner status` shows the live signal level in dB (channel power, dBFS). With the
channel quiet, note the level, then set squelch a few dB above it. The default -66 is a
starting point and may need a few dB either way.

**Frequency calibration (ppm).** SDR crystals are off by a few parts per million, which doesn't
matter for FM but makes SSB sound high- or low-pitched. Find a transmitter you trust to be on
frequency (a TCXO rig) and transmit USB on a known frequency. If you have to move that radio
**down** by X Hz for it to sound right, the SDR listens low: set `ppm` to **+X ÷ MHz**
(e.g. 500 Hz low at 146.45 MHz → `ppm: 3.4`). Move it **up** → negative. It's a property of
the SDR, so it lives only in config.yaml (restart to apply), not in `/scanner`; resets don't touch
it and `/scanner status` shows it. Make sure it's the SDR that's off and not the test radio: check
against a second radio or a known-good station.

**Restarts.** If the receiver or ffmpeg dies, it restarts on the current tuning. A restart of the
whole service goes back to the config's default.

### Receiver checks

- **Does it see the SDR?** With the service stopped:
  `sudo -u discord-audio-bot python3 receiver.py --probe`. You should get
  `device: driver=airspy,...` with sample rates `3e+06, 6e+06` and a gain range. `install.sh`
  runs this too.
- **`/scanner` allowed?** The bot's invite needs the **applications.commands** scope (Discord
  setup step 4). Already invited without it? Re-run the invite URL with it added; Discord says
  the bot is already in the server, authorize anyway (it isn't kicked, roles and overrides
  stay). Leave **General Information → Interactions Endpoint URL** blank: if it's set, Discord
  sends commands there instead of to the bot. Users need **Use Application Commands** in the
  channel (on by default). The log says `slash commands registered` at start.

### Health and monitoring

- **systemd**: the service only counts as started once every mapping is logged in, in its voice
  channel and getting audio. `systemctl status discord-audio-bot` shows a live status line
  (`radio: 146.450 MHz FM`, or `DEGRADED: radio: voice down`). The bot pings systemd's
  watchdog only while healthy: alive but stuck for 3 minutes (`WatchdogSec`) gets it restarted
  like a crash. Logs go to the journal, which rotates them.
- **HTTP**: with `health_port` set (example: 8089), `GET /health` returns 200 or 503 with JSON:
  ```
  {"ok":true,"uptime_s":812,"mappings":[{"name":"radio","ok":true,"discord":true,"voice":true,
   "audio":true,"receiver":true,"audio_age_s":0,"tuned":"146.450 MHz FM · squelch -66 dB · gain 15 dB"}]}
  ```
  For Uptime Kuma, an HTTP monitor on `http://<box>:8089/health` (any 2xx = up) is enough; a
  keyword monitor on `"ok":true` works too.

## Config

See `config.example.yaml`. Per mapping:

| key              | meaning                                                                   |
|------------------|---------------------------------------------------------------------------|
| `name`           | label for logs                                                            |
| `receiver`       | the SDR to run; keys below                                                |
| `channel_id`     | voice channel ID (regular voice channel; Stage channels aren't supported) |
| `token_env`      | name of the variable in `.env` holding this mapping's bot token          |
| `gain_db`        | optional level trim before encoding                                       |
| `bitrate_kbps`   | optional, default 64                                                      |
| `max_latency_ms` | optional, default 400; backlog beyond this is skipped to stay live        |

`defaults:` sets any of the optional keys (and `ffmpeg:`, the ffmpeg path, and `python:`) for all
mappings. After editing the config: `sudo systemctl restart discord-audio-bot`.

`receiver:` keys (all optional):

| key               | default           | meaning                                                          |
|-------------------|-------------------|------------------------------------------------------------------|
| `python`          | `python3`         | Python with numpy, scipy and SoapySDR                            |
| `device`          | `driver=airspy`   | SoapySDR device args (`receiver.py --probe`); add `,serial=…` to pick one of several |
| `sample_rate`     | `3000000`         | SDR rate; Airspy Mini: 3000000 or 6000000                        |
| `frequency_mhz`   | `146.45`          | default channel; `/scanner reset` returns here                          |
| `mode`            | `fm`              | `fm`, `am`, `ssb`, `usb`, `lsb`, `cw`                            |
| `squelch_db`      | `-66`             | -150..0, or `off`                                                |
| `gain_db`         | `15`              | SDR gain                                                         |
| `bands_mhz`       | 2 m, 1.25 m, 70 cm | `[low, high]` pairs; `/scanner freq` refuses anything outside them|
| `presets`         | none              | `name: { frequency_mhz, mode, squelch_db }`, up to 25            |
| `idle_revert_min` | `0`               | go back to the default after this many minutes without a change; 0 = never. Posts a notice (needs **Send Messages** in the channel) |
| `reset_schedule`  | none              | `timezone` + `at:` list of cron times; silently back to the default at each (see below) |
| `deemphasis_us`   | `530`             | FM de-emphasis time constant; 0 = off                            |
| `ppm`             | `0`               | SDR frequency correction, + if the SDR listens low (see "Frequency calibration") |

`reset_schedule` example: every midnight, and 8 pm on the 1st and 3rd Sunday, Pacific time:

```yaml
      reset_schedule:
        timezone: America/Los_Angeles   # any IANA zone; DST is handled
        at:
          - "0 0 * * *"
          - "0 20 * * SUN#1,SUN#3"
```

Times are five-field cron (`minute hour day-of-month month day-of-week`): `*`, lists `1,15`,
ranges `MON-FRI`, steps `*/30`, month and day names, and `SUN#1` = the first Sunday of the month.
As in standard cron, if both day fields are set a time matches when either does. A scheduled
reset posts nothing to Discord; it's in the log as `scheduled reset: ...`.

Server and channel IDs, tokens and presets live only in your `config.yaml` / `.env` on the
machine; neither file is in git.

## Troubleshooting

- **`An invalid token was provided`**: the token in `.env` is wrong or was reset; copy a fresh one.
- **`bot is not in server …`**: the invite (Discord setup step 4) wasn't completed for that bot,
  or `guild_id` is wrong.
- **`missing "Connect"/"Speak" permission`**: fix the bot's role or the channel's overrides
  (Discord setup step 5).
- **`token_env … reuses another mapping's token`**: each mapping needs its own bot.
- **`env var X is empty`**: the `.env` name doesn't match the mapping's `token_env`.
- **Choppy audio**: raise `max_latency_ms` (e.g. 800); check the logs for "skipped … to stay live".
- **`could not register slash commands: Missing Access`**: the bot was invited without the
  **applications.commands** scope; re-invite it (Discord setup step 4). Audio still works meanwhile.
- **`/scanner` doesn't show up**: it appears once the log says `slash commands registered`;
  reload Discord (Ctrl+R) if the menu is stale. It only works in the receiver's voice-channel
  text chat.
- **`receiver failed: ... No module named 'SoapySDR'`**: `python3-soapysdr` isn't installed;
  re-run `sudo ./install.sh`.
- **`receiver failed: RuntimeError: Unable to open ... device`, or `--probe` finds nothing**:
  the Airspy isn't plugged in, another program has it open, or (`--probe` as yourself works
  but not as `discord-audio-bot`) the udev rule didn't apply: replug it, or re-run
  `install.sh`. `lsusb | grep 1d50:60a1` shows whether the box sees it at all.
- **`SDR overflow`** in the log: the box fell behind; use `sample_rate: 3000000`, check
  `top` for something else eating CPU, and use a USB 2/3 port directly (not a hub).
- **Service keeps restarting**: `journalctl -u discord-audio-bot -n 100` shows why; a bad
  token or config error is fatal on purpose so it gets noticed.
- **`/scanner` says Discord sent just `squelch` (no value)**: Discord submitted a dropdown
  suggestion instead of what was typed. Type the whole command and wait for the list to show
  it before pressing Enter. Refused commands are logged with the exact text Discord sent.
- **Silence on a busy channel**: squelch too high; compare `/scanner status`'s signal level to
  the squelch, or `/scanner squelch off` to hear the raw channel.

## Tests

`npm test` (Linux or macOS with ffmpeg; no Discord connection, no SDR): config validation,
command parsing, and the audio → Opus packet path using a generated tone. With Python + numpy +
scipy available (`python3`, or set `PYTHON`) it also runs the receiver end to end on a
synthesized FM signal; otherwise that test is skipped.

`npm run test:receiver` (Python only, no SDR): the receiver's DSP (FM/AM/USB/LSB/CW demod,
adjacent-channel rejection, squelch, retuning, control protocol) on synthesized IQ.
