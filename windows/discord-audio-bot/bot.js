#!/usr/bin/env node
// discord-audio-bot: stream Windows audio devices (e.g. VB-Cable outputs fed by SDRTrunk)
// into Discord voice channels, one bot account per channel. One-way, continuous, no UI.
//
//   node bot.js [config.yaml]        run every mapping in the config
//   node bot.js --list-devices       print the DirectShow audio device names ffmpeg can see
//
// Audio path per mapping:
//   ffmpeg (dshow capture -> 48 kHz stereo Opus, 20 ms frames, Ogg) -> Ogg demux -> latency cap
//   -> @discordjs/voice player -> voice connection (DAVE E2EE via @snazzah/davey, on by default)

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} from "@discordjs/voice";
import { ChannelType, Client, Events, GatewayIntentBits, PermissionFlagsBits } from "discord.js";
import prism from "prism-media";
import YAML from "yaml";

const HERE = dirname(fileURLToPath(import.meta.url));
const FRAME_MS = 20; // Discord voice frame size; ffmpeg must emit exactly this

const log = (who, msg) => console.log(`${new Date().toISOString()} [${who}] ${msg}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- config

function loadConfig(path) {
  if (!existsSync(path)) {
    throw new Error(`config not found: ${path} (copy config.example.yaml to config.yaml)`);
  }
  const cfg = YAML.parse(readFileSync(path, "utf8")) ?? {};
  const env = resolve(dirname(path), ".env");
  if (existsSync(env)) process.loadEnvFile(env); // bot tokens live here, never in the YAML

  const defaults = {
    ffmpeg: "ffmpeg",
    bitrate_kbps: 64,
    max_latency_ms: 400,
    ...(cfg.defaults ?? {}),
  };
  const guildId = String(cfg.guild_id ?? "").trim();
  if (!/^\d{15,22}$/.test(guildId)) throw new Error("guild_id must be the server's numeric ID (quote it)");
  if (!Array.isArray(cfg.mappings) || cfg.mappings.length === 0) throw new Error("mappings: needs at least one entry");

  const seen = { name: new Set(), channel: new Set(), token: new Set() };
  const mappings = cfg.mappings.map((m, i) => {
    const where = `mappings[${i}]`;
    const name = String(m.name ?? `mapping-${i + 1}`);
    const channelId = String(m.channel_id ?? "").trim();
    if (!/^\d{15,22}$/.test(channelId)) throw new Error(`${where}: channel_id must be a numeric voice channel ID (quote it)`);
    if (!m.device && !m.ffmpeg_input) throw new Error(`${where}: set device (DirectShow name) or ffmpeg_input`);
    if (!m.token_env) throw new Error(`${where}: token_env (name of the env var holding this bot's token) is required`);
    const token = process.env[m.token_env];
    if (!token) throw new Error(`${where}: env var ${m.token_env} is empty (put it in .env next to the config)`);
    for (const [k, v] of [["name", name], ["channel", channelId], ["token", token]]) {
      if (seen[k].has(v)) {
        throw new Error(k === "token"
          ? `${where}: token_env ${m.token_env} reuses another mapping's token; a bot can only be in one voice channel per server, so each mapping needs its own bot`
          : `${where}: duplicate ${k} ${v}`);
      }
      seen[k].add(v);
    }
    return {
      name,
      channelId,
      token,
      device: m.device ? String(m.device) : null,
      ffmpegInput: m.ffmpeg_input ?? null, // array of raw ffmpeg input args (testing / non-dshow sources)
      gainDb: Number(m.gain_db ?? defaults.gain_db ?? 0),
      bitrateKbps: Number(m.bitrate_kbps ?? defaults.bitrate_kbps),
      maxLatencyMs: Number(m.max_latency_ms ?? defaults.max_latency_ms),
      ffmpeg: String(m.ffmpeg ?? defaults.ffmpeg),
    };
  });
  return { guildId, mappings };
}

// ---------------------------------------------------------------- audio source

function ffmpegArgs(m) {
  const input = m.ffmpegInput
    ? m.ffmpegInput.map(String)
    // Small dshow buffer = low capture latency (default is ~500 ms).
    : ["-f", "dshow", "-audio_buffer_size", "50", "-i", `audio=${m.device}`];
  const filters = m.gainDb ? ["-af", `volume=${m.gainDb}dB`] : [];
  return [
    "-hide_banner", "-loglevel", "warning", "-nostdin",
    ...input,
    ...filters,
    "-ac", "2", "-ar", "48000",
    "-c:a", "libopus", "-b:a", `${m.bitrateKbps}k`, "-frame_duration", String(FRAME_MS),
    "-f", "ogg", "-page_duration", "20000", "-flush_packets", "1", // one Opus frame per Ogg page: no muxer buffering
    "pipe:1",
  ];
}

// Spawns ffmpeg and returns { stream, stop }. `stream` yields one Opus packet per read().
// Capture runs on the sound card's clock and playback on Node's 20 ms timer; they drift, and
// ffmpeg start-up or any stall leaves a backlog that would otherwise stay as permanent delay.
// Packets wait in our own queue (so it can be trimmed); if more than max_latency_ms piles up,
// the oldest are dropped down to a small jitter buffer and playback is live again.
const JITTER_FRAMES = 3; // dshow delivers ~50 ms chunks; keep this much to ride through them

function startSource(m, onExit) {
  const maxQueued = Math.max(JITTER_FRAMES + 2, Math.round(m.maxLatencyMs / FRAME_MS));
  const ff = spawn(m.ffmpeg, ffmpegArgs(m), { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const demux = new prism.opus.OggDemuxer();
  const queue = [];
  let wanting = false;
  const out = new Readable({
    objectMode: true,
    highWaterMark: 1,
    read() {
      if (queue.length) out.push(queue.shift());
      else wanting = true;
    },
  });
  let dropped = 0;
  let lastDropLog = 0;
  let stopped = false;

  ff.stdout.pipe(demux);
  demux.on("data", (pkt) => {
    if (wanting) {
      wanting = false;
      out.push(pkt);
      return;
    }
    queue.push(pkt);
    if (queue.length > maxQueued) {
      dropped += queue.length - JITTER_FRAMES;
      queue.splice(0, queue.length - JITTER_FRAMES);
      const now = Date.now();
      if (now - lastDropLog > 60_000) {
        log(m.name, `audio backlog over ${m.maxLatencyMs} ms; skipped ${dropped * FRAME_MS} ms to stay live`);
        lastDropLog = now;
        dropped = 0;
      }
    }
  });
  demux.on("error", (e) => log(m.name, `ogg demux error: ${e.message}`));
  ff.stderr.setEncoding("utf8");
  ff.stderr.on("data", (s) => {
    for (const line of s.split(/\r?\n/)) if (line.trim()) log(m.name, `ffmpeg: ${line.trim()}`);
  });
  ff.on("error", (e) => log(m.name, `could not start ffmpeg (${m.ffmpeg}): ${e.message}`));
  ff.on("close", (code, sig) => {
    out.push(null);
    if (!stopped) onExit(`ffmpeg exited (${sig ?? code})`);
  });

  return {
    stream: out,
    queued: () => queue.length + out.readableLength,
    stop() {
      stopped = true;
      ff.kill();
      out.destroy();
    },
  };
}

// ---------------------------------------------------------------- one bot per mapping

class Bridge {
  constructor(m, guildId) {
    this.m = m;
    this.guildId = guildId;
    this.source = null;
    this.connection = null;
    this.restartTimer = null;
    this.sourceBackoff = 1000;
    this.joinBackoff = 2000;
    this.stopping = false;
    this.client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
    // Never pause for lack of listeners: keep draining the source so it stays live, and so
    // nothing piles up while the voice connection is reconnecting.
    this.player = createAudioPlayer({
      behaviors: { noSubscriber: NoSubscriberBehavior.Play, maxMissedFrames: Math.round(5000 / FRAME_MS) },
    });
    this.player.on("error", (e) => log(m.name, `player error: ${e.message}`));
    this.player.on(AudioPlayerStatus.Idle, () => this.scheduleSource("source ended"));
  }

  async start() {
    this.client.once(Events.ClientReady, (c) => {
      log(this.m.name, `logged in as ${c.user.tag}`);
      this.startSource();
      this.join().catch((e) => this.rejoinLater(e.message));
    });
    this.client.on(Events.Error, (e) => log(this.m.name, `gateway error: ${e.message}`));
    await this.client.login(this.m.token);
  }

  // ---- audio
  startSource() {
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.source?.stop();
    this.source = startSource(this.m, (why) => this.scheduleSource(why));
    this.player.play(createAudioResource(this.source.stream, { inputType: StreamType.Opus, silencePaddingFrames: 0 }));
    this.sourceStartedAt = Date.now();
  }

  scheduleSource(why) {
    if (this.stopping || this.restartTimer) return;
    if (Date.now() - (this.sourceStartedAt ?? 0) > 60_000) this.sourceBackoff = 1000; // it ran fine for a while
    log(this.m.name, `${why}; restarting capture in ${this.sourceBackoff / 1000}s`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.startSource();
    }, this.sourceBackoff);
    this.sourceBackoff = Math.min(this.sourceBackoff * 2, 30_000);
  }

  // ---- voice
  async join() {
    const guild = await this.client.guilds.fetch(this.guildId).catch(() => null);
    if (!guild) throw new Error(`bot is not in server ${this.guildId} (invite it first)`);
    const ch = await guild.channels.fetch(this.m.channelId).catch(() => null);
    if (!ch) throw new Error(`channel ${this.m.channelId} not found in that server`);
    if (ch.type !== ChannelType.GuildVoice) throw new Error(`#${ch.name} is not a regular voice channel`);
    const me = guild.members.me ?? (await guild.members.fetchMe());
    const perms = ch.permissionsFor(me);
    for (const [flag, label] of [[PermissionFlagsBits.ViewChannel, "View Channel"], [PermissionFlagsBits.Connect, "Connect"], [PermissionFlagsBits.Speak, "Speak"]]) {
      if (!perms?.has(flag)) throw new Error(`missing "${label}" permission in #${ch.name}`);
    }

    const conn = joinVoiceChannel({
      guildId: guild.id,
      channelId: ch.id,
      adapterCreator: guild.voiceAdapterCreator,
      group: this.m.name, // several bots share one guild: each needs its own connection slot
      selfDeaf: true,
      selfMute: false,
      // daveEncryption defaults to true (E2EE via @snazzah/davey); Discord requires it.
    });
    this.connection = conn;
    conn.on("error", (e) => log(this.m.name, `voice error: ${e.message}`));
    conn.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        // Moved/region change: the library reconnects by itself if one of these follows quickly.
        await Promise.race([
          entersState(conn, VoiceConnectionStatus.Signalling, 5_000),
          entersState(conn, VoiceConnectionStatus.Connecting, 5_000),
        ]);
      } catch {
        if (conn.state.status !== VoiceConnectionStatus.Destroyed) conn.destroy();
      }
    });
    conn.on(VoiceConnectionStatus.Destroyed, () => {
      if (this.connection === conn) this.connection = null;
      if (!this.stopping) this.rejoinLater("voice connection lost");
    });

    await entersState(conn, VoiceConnectionStatus.Ready, 30_000).catch((e) => {
      conn.destroy();
      throw new Error(`voice connect timed out (${e.message})`);
    });
    conn.subscribe(this.player);
    this.joinBackoff = 2000;
    log(this.m.name, `streaming ${this.m.device ? `"${this.m.device}"` : "custom input"} -> #${ch.name}`);
  }

  rejoinLater(why) {
    if (this.stopping || this.rejoinTimer) return;
    log(this.m.name, `${why}; rejoining in ${this.joinBackoff / 1000}s`);
    this.rejoinTimer = setTimeout(() => {
      this.rejoinTimer = null;
      this.join().catch((e) => this.rejoinLater(e.message));
    }, this.joinBackoff);
    this.joinBackoff = Math.min(this.joinBackoff * 2, 60_000);
  }

  async stop() {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    clearTimeout(this.rejoinTimer);
    this.source?.stop();
    this.player.stop(true);
    this.connection?.destroy();
    await this.client.destroy();
  }
}

// ---------------------------------------------------------------- main

// Parses `ffmpeg -list_devices true -f dshow` output into [{ name, alt }] for audio devices.
// `alt` is the device's stable ID ("@device_cm_{...}\\wave_{...}"); either works as `device:`.
function parseDshowDevices(text) {
  const out = [];
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    const dev = line.match(/\]\s+"(.+)"\s+\((audio|video|none)[^)]*\)/);
    if (dev) {
      cur = dev[2] === "audio" ? { name: dev[1], alt: null } : null;
      if (cur) out.push(cur);
      continue;
    }
    const alt = line.match(/Alternative name\s+"(.+)"/);
    if (alt && cur) cur.alt = alt[1];
  }
  return out;
}

function listDevices(ffmpeg = "ffmpeg") {
  const r = spawnSync(ffmpeg, ["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"], { encoding: "utf8" });
  if (r.error) {
    console.error(`could not run ${ffmpeg}: ${r.error.message}`);
    process.exit(1);
  }
  const devices = parseDshowDevices(r.stderr || "");
  if (!devices.length) {
    console.log(r.stderr || "no output (this only works on Windows)");
    return;
  }
  console.log("Audio capture devices (paste either line as a mapping's device:)\n");
  const q = (v) => `'${v.replaceAll("'", "''")}'`; // YAML single quotes: backslashes in IDs stay literal
  for (const d of devices) {
    console.log(`  device: ${q(d.name)}`);
    if (d.alt) console.log(`  device: ${q(d.alt)}   # same device, stable ID`);
    console.log("");
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--list-devices")) return listDevices(process.env.FFMPEG || "ffmpeg");
  const cfgPath = resolve(args.find((a) => !a.startsWith("-")) ?? resolve(HERE, "config.yaml"));

  const cfg = loadConfig(cfgPath);
  log("main", `config ${cfgPath}: ${cfg.mappings.length} mapping(s)`);
  const bridges = cfg.mappings.map((m) => new Bridge(m, cfg.guildId));

  let exiting = false;
  const shutdown = async (sig) => {
    if (exiting) return;
    exiting = true;
    log("main", `${sig}: leaving voice channels`);
    await Promise.allSettled(bridges.map((b) => b.stop()));
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  // Stagger logins a little; a bad token stops the whole service so it's noticed.
  for (const b of bridges) {
    await b.start();
    await sleep(1000);
  }
}

export { ffmpegArgs, loadConfig, parseDshowDevices, startSource };

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => {
    log("main", `fatal: ${e.message}`);
    process.exit(1);
  });
}
