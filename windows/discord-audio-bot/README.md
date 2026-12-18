# discord-audio-bot

Streams audio into Discord voice channels, continuously, one way. One Discord server, any
number of mappings, all from one YAML config. No UI. Each mapping's source is either:

- a **Windows audio device** (e.g. a VB-Cable output fed by an SDR program), or
- a **receiver** the bot runs itself: an SDR (Airspy Mini) demodulated by `receiver.py`
  (FM / AM / SSB), which anyone in the voice channel's text chat can retune with slash
  `/scanner freq 146.52` or `/scanner mode ssb`. See [Receiver mappings](#receiver-mappings).

- **DAVE (Discord's voice E2EE) is supported** through `@discordjs/voice` 0.19.2, which ships
  `@snazzah/davey` and enables DAVE by default. Nothing to configure.
- ffmpeg captures each device (DirectShow) and encodes Opus directly, so there's no native
  Opus module to build on Windows.
- Self-healing: rejoins voice after drops, restarts capture if a device vanishes or ffmpeg exits,
  and drops audio rather than drifting behind live (`max_latency_ms`).

## One bot per channel

A Discord bot can only be in **one voice channel per server**. So each mapping needs its own bot
application and token. The program runs them all; you just make N bots.

## Setup

1. **Discord side**: make one bot per mapping and invite it. See
   [Discord setup](#discord-setup-once-per-mapping) below.

2. **Install tools** on the Windows machine (elevated PowerShell):
   ```powershell
   winget install OpenJS.NodeJS.LTS    # Node 22.12+ required
   winget install Gyan.FFmpeg
   winget install NSSM.NSSM
   ```
   Open a new shell afterwards so PATH picks them up.

   Windows blocks PowerShell scripts by default, which breaks `npm` ("npm.ps1 cannot be loaded
   because running scripts is disabled"). Allow local scripts once:
   ```powershell
   Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
   ```
   (Or call `npm.cmd` instead of `npm` everywhere below.)

3. **Get the code and dependencies**:
   ```powershell
   cd C:\
   git clone https://github.com/acceptableEngineering/evsrt.org.git
   cd evsrt.org\windows\discord-audio-bot
   npm ci
   ```

4. **Configure**:
   ```powershell
   copy config.example.yaml config.yaml
   copy .env.example .env
   npm run list-devices     # paste-ready device: lines, see "Finding the audio device" below
   notepad config.yaml      # server ID, and per mapping: device, channel ID, token_env
   notepad .env             # one bot token per mapping
   ```

5. **Try it in the foreground**: `npm start`. Each mapping should log
   `logged in as …` then `streaming "<device>" -> #<channel>`, and the bot appears in its voice
   channel. Ctrl+C to stop.

6. **Install as a service** (elevated): `powershell -ExecutionPolicy Bypass -File .\install-service.ps1`
   It starts at boot, restarts on crash, and logs to `logs\bot.log` (rotated at 10 MB).

## Discord setup (once per mapping)

You need **Manage Server** on the target server to add bots. Repeat steps 1–4 for every
device → channel mapping; each mapping gets its own bot.

1. **Create the application**
   - Go to <https://discord.com/developers/applications> → **New Application**.
   - Name it after what it carries (this becomes the bot's name in the voice channel; you can
     change it later). Accept the terms → **Create**.
   - Optional: set an app icon on **General Information**; it becomes the bot's avatar.

2. **Get the bot token**
   - Left menu → **Bot** → **Reset Token** → confirm (and 2FA if asked) → **Copy**.
   - Paste it into `.env` on the Windows machine under a name of your choosing, e.g.
     `BOT_CHANNEL_1=...`, and use that same name as the mapping's `token_env` in `config.yaml`.
   - The token is shown **once**. Lost it or leaked it? **Reset Token** again and update `.env`.
     Never commit `.env` or paste the token anywhere else.
   - Leave all **Privileged Gateway Intents** off; the bot doesn't need them.

3. **Make it private** (so nobody else can add it to their server)
   - Left menu → **Installation** → **Install Link** → **None** → Save.
   - Left menu → **Bot** → turn **Public Bot** off → Save.

4. **Invite it to your server**
   - Left menu → **OAuth2** → **OAuth2 URL Generator**.
   - Scopes: tick **bot**, and also **applications.commands** if this bot will run a
     [receiver mapping](#receiver-mappings) (that's what lets it add the `/scanner` command).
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

## Finding the audio device

`npm run list-devices` asks ffmpeg for every DirectShow audio capture device and prints each
one ready to paste into `config.yaml`:

```
  device: 'CABLE Output (VB-Audio Virtual Cable)'
  device: '@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\wave_{...}'   # same device, stable ID
```

- Use **either** line. The friendly name is easier to read; the `@device_cm_…` ID survives the
  device being renamed (Sound control panel, or Windows adding a "2- " prefix after a driver
  reinstall). With several VB-Cables, the ID is the safer choice.
- Keep the **single quotes**: the ID contains a backslash, which double quotes would mangle.
- Pick the cable's **Output** (the recording side). SDRTrunk plays into `CABLE Input`;
  the bot records from `CABLE Output`.
- Not listed? It's disabled or hidden: Sound control panel → Recording → right-click →
  Show Disabled Devices → Enable.
- Same thing without the bot: `ffmpeg -hide_banner -list_devices true -f dshow -i dummy`

## Receiver mappings

A receiver mapping runs an SDR directly, with no SDR program, virtual cable or GUI involved:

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

### Receiver setup (Windows)

1. **Free the SDR.** Close SDRTrunk / SDR# / anything else using it, and turn off their
   autostart. Only one program can hold an SDR.
2. **Install radioconda** (Python + numpy + scipy + SoapySDR with the Airspy driver, all
   prebuilt): download the Windows installer from
   <https://github.com/ryanvolz/radioconda/releases> and run it. Where it lands depends on the
   installer's choice ("All Users" -> `C:\ProgramData\radioconda`, "Just Me" -> under your user
   folder). Find its `python.exe`:
   ```powershell
   Get-ChildItem C:\ProgramData\radioconda\python.exe, $env:USERPROFILE\radioconda\python.exe, $env:LOCALAPPDATA\radioconda\python.exe -ErrorAction SilentlyContinue | Select FullName
   ```
   That full path is what goes in `python:` below (a wrong one shows up in the log as
   `could not start receiver (...): spawn ... ENOENT`).
3. **Check it sees the SDR.** In the folder of this README:
   ```powershell
   <path to radioconda's python.exe> receiver.py --probe
   ```
   You should get `device: driver=airspy,...` with sample rates `3e+06, 6e+06` and a gain range.
   "No SDRs found" = something else still has it open, or the Airspy's USB driver is missing
   (if SDRTrunk could use it, the driver is fine).
4. **Configure** the mapping in `config.yaml` (see the `radio` example in
   `config.example.yaml`): set `python:` to the full path of radioconda's `python.exe`, and the
   bot's `channel_id` / `token_env` like any mapping.
5. **Allow the `/scanner` command**: re-run the bot's invite URL with the **applications.commands**
   scope added (Discord setup step 4), for the bot whose token this mapping uses. Tick only
   **bot** and **applications.commands** (any other scope makes it demand a Redirect URI).
   Discord says the bot is already in the server; authorize anyway. It isn't kicked, and its roles
   and channel overrides stay. Leave **General Information → Interactions Endpoint URL** blank:
   if it's set, Discord sends commands there instead of to the bot. Users need **Use Application
   Commands** in the channel (on by default).
   The bot registers its commands for your server when it starts; the log says
   `slash commands registered` (this also removes any commands an older version registered).
6. `npm start` to try it, then `Restart-Service DiscordAudioBot`.

## Config

See `config.example.yaml`. Per mapping:

| key              | meaning                                                                   |
|------------------|---------------------------------------------------------------------------|
| `name`           | label for logs                                                            |
| `device`         | DirectShow device name or `@device_cm_…` ID (`npm run list-devices`)     |
| `receiver`       | instead of `device`: run an SDR; keys below                               |
| `channel_id`     | voice channel ID (regular voice channel; Stage channels aren't supported) |
| `token_env`      | name of the variable in `.env` holding this mapping's bot token          |
| `gain_db`        | optional level trim before encoding                                       |
| `bitrate_kbps`   | optional, default 64                                                      |
| `max_latency_ms` | optional, default 400; backlog beyond this is skipped to stay live        |

`defaults:` sets any of the optional keys (and `ffmpeg:`, the ffmpeg path, and `python:`) for all
mappings. After editing the config: `Restart-Service DiscordAudioBot`.

`receiver:` keys (all optional except `python` on Windows):

| key               | default           | meaning                                                          |
|-------------------|-------------------|------------------------------------------------------------------|
| `python`          | `python`          | full path to radioconda's `python.exe`                           |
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
- **ffmpeg `Could not find audio only device`**: the name must match `list-devices` exactly.
  If it works with `npm start` but not as a service, set the service to log on as the
  desktop user: `nssm set DiscordAudioBot ObjectName .\<user> <password>`, then restart it.
- **`env var X is empty`**: the `.env` name doesn't match the mapping's `token_env`.
- **Choppy audio**: raise `max_latency_ms` (e.g. 800); check the logs for "skipped … to stay live".
- **`could not register slash commands: Missing Access`**: the bot was invited without the
  **applications.commands** scope; re-invite it (Discord setup step 4). Audio still works meanwhile.
- **`/scanner` doesn't show up**: it appears once the log says `slash commands registered`;
  restart Discord (Ctrl+R) if the menu is stale. It only works in the receiver's voice-channel
  text chat.
- **`receiver failed: ... No module named 'SoapySDR'` / `DLL load failed`**: `python:` isn't
  radioconda's `python.exe`, or isn't a full path.
- **`receiver failed: RuntimeError: Unable to open ... device`, or `--probe` finds nothing**:
  another program has the SDR open (SDRTrunk still running?).
- **`SDR overflow`** in the log: the PC fell behind; use `sample_rate: 3000000`.
- **Silence on a busy channel**: squelch too high; compare `/scanner status`'s signal level to
  the squelch, or `/scanner squelch off` to hear the raw channel.

## Tests

`npm test` (any OS with ffmpeg; no Discord connection): config validation, command parsing, and
the capture → Opus packet path using a generated tone. With Python + numpy + scipy available
(set `PYTHON` to its path, e.g. radioconda's) it also runs the receiver end to end on a
synthesized FM signal; otherwise that test is skipped.

`npm run test:receiver` (Python only, no SDR): the receiver's DSP (FM/AM/USB/LSB/CW demod,
adjacent-channel rejection, squelch, retuning, control protocol) on synthesized IQ.
