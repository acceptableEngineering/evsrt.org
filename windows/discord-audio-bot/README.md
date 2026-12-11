# discord-audio-bot

Streams Windows audio devices (e.g. VB-Cable outputs fed by SDRTrunk) into Discord voice
channels, continuously, one way. One Discord server, any number of
**device → voice channel** mappings, all from one YAML config. No UI.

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
   - Scopes: tick **bot**.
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

## Config

See `config.example.yaml`. Per mapping:

| key              | meaning                                                                   |
|------------------|---------------------------------------------------------------------------|
| `name`           | label for logs                                                            |
| `device`         | DirectShow device name or `@device_cm_…` ID (`npm run list-devices`)     |
| `channel_id`     | voice channel ID (regular voice channel; Stage channels aren't supported) |
| `token_env`      | name of the variable in `.env` holding this mapping's bot token          |
| `gain_db`        | optional level trim before encoding                                       |
| `bitrate_kbps`   | optional, default 64                                                      |
| `max_latency_ms` | optional, default 400; backlog beyond this is skipped to stay live        |

`defaults:` sets any of the optional keys (and `ffmpeg:`, the ffmpeg path) for all mappings.
After editing the config: `Restart-Service DiscordAudioBot`.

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

## Tests

`npm test` (any OS with ffmpeg; no Discord connection): config validation and the capture →
Opus packet path using a generated tone.
