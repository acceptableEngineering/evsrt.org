#!/usr/bin/env node
// discord-audio-bot: run SDR receivers and stream each into a Discord voice channel, one bot
// account per channel. Runs headless on Linux (Debian) as a systemd service; see README.
// One-way, continuous, no UI. Receiver mappings are retuned with /scanner typed in the voice
// channel's own text chat (/scanner freq 146.52, /scanner mode ssb, /scanner help, ...).
//
//   node bot.js [config.yaml]        run every mapping in the config
//
// Optional health check (health_port in the config): GET /health -> 200 when every mapping is
// logged in, in its voice channel and getting audio, else 503; JSON body says which part failed.
//
// Audio path per mapping:
//   receiver.py (SDR -> demod -> 24 kHz PCM) -> ffmpeg (48 kHz stereo Opus, 20 ms frames, Ogg)
//   then: Ogg demux -> latency cap -> @discordjs/voice player -> voice connection
//         (DAVE E2EE via @snazzah/davey, on by default)

import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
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
import {
  ApplicationCommandOptionType as Opt,
  ChannelType,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  PermissionFlagsBits,
} from "discord.js";
import prism from "prism-media";
import YAML from "yaml";

const HERE = dirname(fileURLToPath(import.meta.url));
const FRAME_MS = 20; // Discord voice frame size; ffmpeg must emit exactly this
const RECEIVER_PY = resolve(HERE, "receiver.py");
const RX_RATE = 24000; // receiver.py's PCM output rate
const MODES = ["fm", "am", "usb", "lsb", "cw"];
const SQUELCH_RANGE = [-150, 0];
const DEFAULT_BANDS = [[144, 148], [222, 225], [420, 450]]; // 2 m, 1.25 m, 70 cm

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
  let health = null;
  if (cfg.health_port !== undefined && cfg.health_port !== null && cfg.health_port !== "") {
    const port = Number(cfg.health_port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("health_port must be a TCP port (1-65535)");
    health = { port, bind: String(cfg.health_bind ?? "0.0.0.0") };
  }
  if (!/^\d{15,22}$/.test(guildId)) throw new Error("guild_id must be the server's numeric ID (quote it)");
  if (!Array.isArray(cfg.mappings) || cfg.mappings.length === 0) throw new Error("mappings: needs at least one entry");

  const seen = { name: new Set(), channel: new Set(), token: new Set() };
  const mappings = cfg.mappings.map((m, i) => {
    const where = `mappings[${i}]`;
    const name = String(m.name ?? `mapping-${i + 1}`);
    const channelId = String(m.channel_id ?? "").trim();
    if (!/^\d{15,22}$/.test(channelId)) throw new Error(`${where}: channel_id must be a numeric voice channel ID (quote it)`);
    if (m.device) throw new Error(`${where}: sound-device capture (device:) is no longer supported; use a receiver: mapping`);
    if (m.receiver && m.ffmpeg_input) throw new Error(`${where}: set either receiver or ffmpeg_input, not both`);
    if (!m.ffmpeg_input && !m.receiver) throw new Error(`${where}: receiver: is required`);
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
      ffmpegInput: m.ffmpeg_input ?? null, // array of raw ffmpeg input args (tests only)
      gainDb: Number(m.gain_db ?? defaults.gain_db ?? 0),
      bitrateKbps: Number(m.bitrate_kbps ?? defaults.bitrate_kbps),
      maxLatencyMs: Number(m.max_latency_ms ?? defaults.max_latency_ms),
      ffmpeg: String(m.ffmpeg ?? defaults.ffmpeg),
      receiver: m.receiver ? parseReceiver(m.receiver, `${where}.receiver`, defaults) : null,
    };
  });
  return { guildId, mappings, health };
}

// ---- lenient input parsing (people type these in Discord: be forgiving, be clear when not)

// "146.45", "146.450", "146.45 MHz", "146,45", "146450 kHz", "146450" (kHz), "146450000" (Hz),
// "1.2 GHz" -> MHz. Throws with an example when it can't make sense of it.
function parseFreq(input) {
  const raw = String(input ?? "").trim();
  let s = raw.toLowerCase().replace(/(\d)\s+(?=[a-z])/, "$1"); // "146.45 MHz"; "146 45" stays invalid
  s = (s.match(/,/g) ?? []).length > 1 ? s.replaceAll(",", "") : s.replace(",", "."); // 146,450,000 | 146,45
  const m = s.match(/^(\d+(?:\.\d*)?|\.\d+)(ghz|g|mhz|m|khz|k|hz)?$/);
  if (!m) throw new Error(`couldn't read "${raw}" as a frequency; try something like 146.45`);
  let v = Number(m[1]);
  const unit = m[2] ?? "";
  if (unit === "ghz" || unit === "g") v *= 1e3;
  else if (unit === "khz" || unit === "k") v /= 1e3;
  else if (unit === "hz") v /= 1e6;
  else if (!unit && v >= 1e6) v /= 1e6; // bare Hz: 146450000
  else if (!unit && v >= 3e3) v /= 1e3; // bare kHz: 146450
  if (!(v > 0)) throw new Error(`couldn't read "${raw}" as a frequency; try something like 146.45`);
  return Math.round(v * 1e6) / 1e6;
}

// "fm", "FM", "F.M.", "nfm", "Narrow FM", "a.m.", "SSB", "upper", "Lower sideband" ...
// "ssb" is the ham convention: LSB below 10 MHz, USB above.
function parseMode(input, mhz) {
  const s = String(input ?? "").toLowerCase().replace(/[^a-z]/g, "");
  const m = {
    fm: "fm", nfm: "fm", narrowfm: "fm", fmn: "fm", nbfm: "fm",
    am: "am",
    usb: "usb", upper: "usb", uppersideband: "usb", u: "usb",
    lsb: "lsb", lower: "lsb", lowersideband: "lsb", l: "lsb",
    ssb: "ssb", sideband: "ssb", singlesideband: "ssb",
    cw: "cw", morse: "cw",
  }[s];
  if (!m) throw new Error(`mode "${String(input ?? "").trim()}" isn't one I know; use fm, am, ssb, usb, lsb or cw`);
  return m === "ssb" ? (mhz < 10 ? "lsb" : "usb") : m;
}

// "-66", "-66 dB", "−66" (Unicode minus), "66" (squelch only: read as -66), "off"/"open" (squelch).
function parseDb(input, what) {
  const raw = String(input ?? "").trim();
  const s = raw.toLowerCase().replace(/[\u2212\u2013\u2014]/g, "-").replace(/\s+/g, "").replace(/db$/, "");
  if (what === "squelch" && /^(off|open|none|min)$/.test(s)) return SQUELCH_RANGE[0];
  if (!/^[-+]?(\d+(\.\d*)?|\.\d+)$/.test(s)) throw new Error(`couldn't read "${raw}" as ${what} in dB; try ${what === "squelch" ? "-66" : "15"}`);
  let v = Number(s);
  if (what === "squelch") {
    if (v > 0) v = -v; // squelch thresholds are negative; "66" means -66
    if (v < SQUELCH_RANGE[0]) throw new Error(`squelch must be ${SQUELCH_RANGE[0]}..${SQUELCH_RANGE[1]} dB (off = always open)`);
  } else if (v < 0) {
    throw new Error("gain must be 0 dB or more");
  }
  return v;
}

// SDR frequency correction in parts per million; + = the SDR listens low (tunes it up).
// Config only (per device), deliberately not a /scanner command.
function parsePpm(input, where = "ppm") {
  const s = String(input ?? "").trim().toLowerCase().replace(/[\u2212\u2013]/g, "-").replace(/\s*ppm$/, "");
  const v = Number(s);
  if (s === "" || !Number.isFinite(v) || v < -200 || v > 200) throw new Error(`${where}: must be a number of ppm, -200..200 (e.g. 3.4)`);
  return v;
}

const presetKey = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
const findPreset = (presets, name) => Object.keys(presets).find((k) => presetKey(k) === presetKey(name));

const inBands = (bands, mhz) => bands.some(([lo, hi]) => mhz >= lo && mhz <= hi);
const bandList = (bands) => bands.map(([lo, hi]) => `${lo}-${hi}`).join(", ");

function parseReceiver(r, where, defaults) {
  const bands = r.bands_mhz ?? DEFAULT_BANDS;
  if (!Array.isArray(bands) || !bands.length) throw new Error(`${where}.bands_mhz: list of [low, high] MHz pairs`);
  for (const b of bands) {
    if (!Array.isArray(b) || b.length !== 2 || !(Number(b[0]) < Number(b[1]))) {
      throw new Error(`${where}.bands_mhz: each band is [low, high] in MHz, low < high (got ${JSON.stringify(b)})`);
    }
  }
  const bandsN = bands.map(([lo, hi]) => [Number(lo), Number(hi)]);
  const squelch = (v, w) => {
    try {
      return parseDb(v, "squelch");
    } catch (e) {
      throw new Error(`${w}: squelch_db: ${e.message}`);
    }
  };
  const tuning = (t, w) => {
    let freq, mode;
    try {
      freq = parseFreq(t.frequency_mhz);
      mode = parseMode(t.mode ?? "fm", freq);
    } catch (e) {
      throw new Error(`${w}: ${e.message}`);
    }
    if (!inBands(bandsN, freq)) throw new Error(`${w}: frequency_mhz ${t.frequency_mhz} is not inside bands_mhz (${bandList(bandsN)})`);
    const out = { freq, mode };
    if (t.squelch_db !== undefined) out.squelch = squelch(t.squelch_db, w);
    return out;
  };
  const def = tuning({ frequency_mhz: 146.45, mode: "fm", ...r }, where);
  const gain = Number(r.gain_db ?? 15);
  if (!Number.isFinite(gain) || gain < 0) throw new Error(`${where}: gain_db must be a number >= 0`);
  const presets = {};
  for (const [name, p] of Object.entries(r.presets ?? {})) {
    if (!/^[a-z0-9_-]{1,32}$/i.test(name)) throw new Error(`${where}.presets: name "${name}" must be letters, digits, - or _ (max 32)`);
    if (findPreset(presets, name)) throw new Error(`${where}.presets: "${name}" clashes with another preset name`);
    presets[name] = tuning(p ?? {}, `${where}.presets.${name}`);
  }
  if (Object.keys(presets).length > 25) throw new Error(`${where}.presets: Discord allows at most 25`);
  const idle = Number(r.idle_revert_min ?? 0);
  if (!Number.isFinite(idle) || idle < 0) throw new Error(`${where}: idle_revert_min must be >= 0 (0 = off)`);
  return {
    device: String(r.device ?? "driver=airspy"),
    sampleRate: Number(r.sample_rate ?? 3000000),
    deemphUs: Number(r.deemphasis_us ?? 530),
    ppm: parsePpm(r.ppm ?? 0, `${where}.ppm`),
    python: String(r.python ?? defaults.python ?? "python3"),
    bands: bandsN,
    presets,
    idleRevertMin: idle,
    resetSchedule: parseSchedule(r.reset_schedule, `${where}.reset_schedule`),
    default: { freq: def.freq, mode: def.mode, squelch: squelch(r.squelch_db ?? -66, where), gain },
    synth: r.synth ? String(r.synth) : null, // tests only: receiver.py --synth
  };
}

// ---------------------------------------------------------------- scheduled resets
// Five-field cron ("minute hour day-of-month month day-of-week") evaluated in a named time zone.
// Fields take *, lists, ranges and steps; months JAN-DEC and days SUN-SAT by name; and
// day-of-week "SUN#1" = first Sunday of the month (Quartz-style). As in standard cron, if both
// day fields are restricted a time matches when EITHER does.

const DOW = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function cronField(text, lo, hi, names = {}) {
  const num = (s) => {
    const v = names[s.toLowerCase()] ?? (/^\d+$/.test(s) ? Number(s) : NaN);
    if (!(v >= lo && v <= hi)) throw new Error(`"${s}" is not in ${lo}-${hi}`);
    return v;
  };
  const set = new Set();
  for (const part of text.split(",")) {
    const m = part.match(/^(\*|[a-z0-9]+(?:-[a-z0-9]+)?)(?:\/(\d+))?$/i);
    if (!m) throw new Error(`can't read "${part}"`);
    const [a, b] = m[1] === "*" ? [lo, hi] : m[1].includes("-") ? m[1].split("-").map(num) : [num(m[1]), m[2] ? hi : num(m[1])];
    const step = Number(m[2] ?? 1);
    if (!(step >= 1) || a > b) throw new Error(`can't read "${part}"`);
    for (let v = a; v <= b; v += step) set.add(v);
  }
  return set;
}

function parseCron(expr) {
  const f = String(expr ?? "").trim().split(/\s+/);
  if (f.length !== 5) throw new Error(`"${expr}" needs 5 fields: minute hour day-of-month month day-of-week`);
  const minute = cronField(f[0], 0, 59);
  const hour = cronField(f[1], 0, 23);
  const dom = cronField(f[2], 1, 31);
  const month = cronField(f[3], 1, 12, MON);
  const nth = []; // [weekday, n] from "SUN#1"
  const plain = f[4].split(",").filter((part) => {
    const m = part.match(/^([a-z0-9]+)#([1-5])$/i);
    if (!m) return true;
    nth.push([[...cronField(m[1], 0, 7, DOW)][0] % 7, Number(m[2])]);
    return false;
  });
  const dow = plain.length ? new Set([...cronField(plain.join(","), 0, 7, DOW)].map((d) => d % 7)) : new Set();
  const domAny = f[2] === "*";
  const dowAny = f[4] === "*";
  return (t) => {
    if (!minute.has(t.minute) || !hour.has(t.hour) || !month.has(t.month)) return false;
    const dowHit = dow.has(t.weekday) || nth.some(([d, n]) => d === t.weekday && Math.ceil(t.day / 7) === n);
    if (domAny && dowAny) return true;
    if (domAny) return dowHit;
    if (dowAny) return dom.has(t.day);
    return dom.has(t.day) || dowHit;
  };
}

// Wall-clock fields of `date` in time zone `tz` (e.g. America/Los_Angeles; DST handled by Intl).
function zonedParts(date, tz) {
  const parts = {};
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", weekday: "short",
  });
  for (const { type, value } of fmt.formatToParts(date)) parts[type] = value;
  return {
    year: Number(parts.year), month: Number(parts.month), day: Number(parts.day),
    hour: Number(parts.hour), minute: Number(parts.minute), weekday: DOW[parts.weekday.toLowerCase()],
  };
}

function parseSchedule(s, where) {
  if (!s) return null;
  const tz = String(s.timezone ?? "America/Los_Angeles");
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    throw new Error(`${where}.timezone: unknown time zone "${tz}" (e.g. America/Los_Angeles)`);
  }
  const at = Array.isArray(s.at) ? s.at : [s.at];
  if (!at.length || at.some((x) => !x)) throw new Error(`${where}.at: list of cron times, e.g. "0 0 * * *" (midnight)`);
  const matchers = at.map((expr) => {
    try {
      return parseCron(expr);
    } catch (e) {
      throw new Error(`${where}.at: ${e.message}`);
    }
  });
  return { tz, at: at.map(String), due: (date) => { const p = zonedParts(date, tz); return matchers.some((m) => m(p)); } };
}

// ---------------------------------------------------------------- receiver control

// Turns one parsed command into a change for receiver.py. Pure (unit-tested): returns
// { set: {...} }, { status: true } or { error: "..." }. `state` is the current tuning.
function planCommand(rcv, state, name, opts = {}) {
  try {
    switch (name) {
      case "freq": {
        const mhz = parseFreq(opts.mhz);
        if (!inBands(rcv.bands, mhz)) return { error: `${mhz} MHz is outside the allowed bands (${bandList(rcv.bands)} MHz)` };
        const set = { freq: mhz };
        if (opts.mode) set.mode = parseMode(opts.mode, mhz);
        return { set };
      }
      case "mode":
        return { set: { mode: parseMode(opts.mode, state.freq) } };
      case "squelch":
        return { set: { squelch: parseDb(opts.db, "squelch") } };
      case "gain":
        return { set: { gain: parseDb(opts.db, "gain") } };
      case "preset": {
        const key = findPreset(rcv.presets, opts.name);
        if (!key) return { error: `no preset "${opts.name}" (have: ${Object.keys(rcv.presets).join(", ") || "none"})` };
        return { set: { ...rcv.presets[key] } };
      }
      case "reset":
        return { set: { ...rcv.default } };
      case "status":
        return { status: true };
      default:
        return { error: `unknown command ${name}` };
    }
  } catch (e) {
    return { error: e.message };
  }
}

// receiver.py speaks Hz; everything on this side (config, commands, messages) is MHz.
const toRx = (set) => (set.freq === undefined ? set : { ...set, freq: Math.round(set.freq * 1e6) });
const fromRx = (s) => ({ ...s, freq: s.freq / 1e6 });

// Log lines skip the emoji (plain-text logs, journald).
const plain = (s) => describe(s).replace(/^\S+ /, "");

function describe(s) {
  const level = s.level === undefined ? "" : ` · signal ${s.level.toFixed(1)} dB (${s.open ? "open" : "squelched"})`;
  const ppm = s.ppm ? ` · ${s.ppm > 0 ? "+" : ""}${s.ppm} ppm` : "";
  return `📻 ${s.freq.toFixed(4).replace(/0$/, "")} MHz ${s.mode.toUpperCase()} · squelch ${s.squelch} dB · gain ${s.gain} dB${ppm}${level}`;
}

// ---- the one slash command: /scanner [text]
// Discord can't run a bare parent command once it has sub-commands, and bare /scanner must
// show help, so it's a single command with one free-text option that we parse ourselves.

const SCANNER = "scanner";
const VERBS = {
  freq: "freq", f: "freq", fr: "freq", frequency: "freq", tune: "freq",
  mode: "mode", m: "mode",
  squelch: "squelch", sq: "squelch", sql: "squelch",
  gain: "gain", g: "gain",
  preset: "preset", p: "preset",
  status: "status", st: "status", s: "status", info: "status",
  reset: "reset", default: "reset", home: "reset",
  help: "help", h: "help", "?": "help",
};

// "/scanner <text>" -> { name, opts } for planCommand, or { help: true }.
function parseScanner(rcv, text) {
  const words = String(text ?? "").trim().replace(/^\/+/, "").split(/\s+/).filter(Boolean);
  if (!words.length) return { help: true };
  const verb = VERBS[words[0].toLowerCase()];
  const rest = words.slice(1);
  if (!verb) {
    // Shortcuts: "/scanner 146.45 [fm]" and "/scanner <preset>".
    if (findPreset(rcv.presets, words.join(" "))) return { name: "preset", opts: { name: words.join(" ") } };
    if (/^[\d.,]/.test(words[0])) return parseScanner(rcv, `freq ${words.join(" ")}`);
    return { error: `"${words[0]}" isn't a scanner command. Try \`/scanner help\`.` };
  }
  if (verb === "help") return { help: true };
  if (verb === "status" || verb === "reset") return { name: verb, opts: {} };
  if (!rest.length) {
    // Usually Discord sent a dropdown suggestion ("squelch ") instead of what was typed after it.
    const eg = { freq: "146.52", mode: "fm", squelch: "-70", gain: "15", preset: Object.keys(rcv.presets)[0] ?? "name" }[verb];
    return { error: `Discord sent just \`${verb}\` with no value. Type the whole thing, e.g. \`/scanner ${verb} ${eg}\`, and wait for the suggestion list to show it before pressing Enter.` };
  }
  const arg = rest.join(" ");
  if (verb === "freq") {
    // Last word(s) may be a mode: "146.45 fm", "146.450 MHz narrow fm", "7.2 lower sideband".
    for (let k = Math.min(2, rest.length - 1); k >= 1; k--) {
      const modeText = rest.slice(-k).join(" ");
      try {
        parseMode(modeText, 0);
        return { name: "freq", opts: { mhz: rest.slice(0, -k).join(" "), mode: modeText } };
      } catch {
        /* not a mode */
      }
    }
    return { name: "freq", opts: { mhz: arg } };
  }
  if (verb === "mode") return { name: "mode", opts: { mode: arg } };
  if (verb === "preset") return { name: "preset", opts: { name: arg } };
  return { name: verb, opts: { db: arg } };
}

function scannerPlan(rcv, state, text) {
  const cmd = parseScanner(rcv, text);
  if (cmd.help || cmd.error) return cmd;
  return planCommand(rcv, state, cmd.name, cmd.opts);
}

function helpText(rcv, state) {
  const d = rcv.default;
  const lines = [
    "**/scanner** controls the radio in this channel. Last command wins.",
    "`/scanner freq 146.52` · `/scanner freq 146.52 fm` · or just `/scanner 146.52`",
    "`/scanner mode fm|am|ssb|usb|lsb|cw` (ssb = LSB below 10 MHz, USB above; cw = set the carrier frequency, heard as a 700 Hz tone)",
    "`/scanner squelch -66` (`off` = always open) · `/scanner gain 15`",
    "`/scanner status` (signal level, only you see it) · `/scanner reset` (back to default)",
  ];
  const presets = Object.keys(rcv.presets);
  if (presets.length) lines.push(`\`/scanner preset <name>\`: ${presets.map((n) => `\`${n}\``).join(", ")}`);
  lines.push(`Allowed: ${bandList(rcv.bands)} MHz. Default: ${d.freq} MHz ${d.mode.toUpperCase()}, squelch ${d.squelch} dB.`);
  if (state) lines.push(`Now: ${describe(state)}`);
  return lines.join("\n");
}

function commandDefs() {
  return [{
    name: SCANNER,
    description: "Control the radio in this channel (/scanner help)",
    options: [{ type: Opt.String, name: "command", description: "e.g. freq 146.45 · mode fm · squelch -66 · status · help", required: false, autocomplete: true, max_length: 100 }],
  }];
}

// Autocomplete for the free-text option: command words, then modes or preset names.
function suggest(rcv, typed) {
  const s = String(typed ?? "").replace(/^\s+/, "");
  const words = s.split(/\s+/);
  const opt = (v) => ({ name: v, value: v });
  const presets = Object.keys(rcv.presets);
  if (words.length <= 1) {
    const k = presetKey(words[0]);
    const verbs = ["freq ", "mode ", "squelch ", "gain ", ...(presets.length ? ["preset "] : []), "status", "reset", "help"];
    return [...verbs, ...presets].filter((v) => presetKey(v).startsWith(k)).slice(0, 25).map(opt);
  }
  const verb = VERBS[words[0].toLowerCase()];
  const head = `${words[0]} `;
  const k = presetKey(words.slice(1).join(" "));
  const list = verb === "mode" ? ["fm", "am", "ssb", "usb", "lsb", "cw"] : verb === "preset" ? presets : verb === "squelch" ? ["-66", "-70", "-80", "off"] : [];
  const hits = list.filter((v) => presetKey(v).startsWith(k)).slice(0, 25).map((v) => opt(head + v));
  return hits.length ? hits : [opt(s.slice(0, 100))];
}

// Runs receiver.py and talks to it: PCM on stdout, JSON lines on stdin/stderr.
class RxProcess {
  constructor(name, rcv, state) {
    this.name = name;
    this.pending = new Map();
    this.nextId = 1;
    this.ready = false;
    const args = [
      "-u", RECEIVER_PY,
      "--device", rcv.device, "--rate", String(rcv.sampleRate),
      "--freq", String(state.freq), "--mode", state.mode,
      "--squelch", String(state.squelch), "--gain", String(state.gain),
      "--deemph-us", String(rcv.deemphUs),
      "--ppm", String(state.ppm ?? rcv.ppm),
      ...(rcv.synth ? ["--synth", rcv.synth] : []),
    ];
    this.proc = spawn(rcv.python, args, { stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stdin.on("error", () => {}); // receiver gone; 'close' handles it
    this.proc.on("error", (e) => log(name, `could not start receiver (${rcv.python}): ${e.message}`));
    this.proc.on("close", () => {
      for (const p of this.pending.values()) p.reject(new Error("receiver stopped"));
      this.pending.clear();
    });
    createInterface({ input: this.proc.stderr }).on("line", (line) => this.onLine(line));
  }

  onLine(line) {
    // SoapySDR prints bare status characters ("O" = overflow) without a newline, so a reply can
    // arrive as "OOOO@@ {...}": look for the marker anywhere in the line.
    const at = line.indexOf("@@ ");
    const before = (at < 0 ? line : line.slice(0, at)).trim();
    if (before) log(this.name, `receiver: ${before}`);
    if (at < 0) return;
    let msg;
    try {
      msg = JSON.parse(line.slice(at + 3));
    } catch {
      log(this.name, `receiver: unreadable reply: ${line.slice(at, at + 200)}`);
      return;
    }
    if (msg.fatal) log(this.name, `receiver failed: ${msg.fatal}`);
    if (msg.ready) {
      this.ready = true;
      log(this.name, `receiver up: ${plain(fromRx(msg.state))}`);
    }
    if (msg.id === undefined) return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    const ms = Date.now() - p.sent;
    if (ms > 1000) log(this.name, `receiver took ${ms} ms to answer (queued ${msg.queued_ms ?? "?"} ms in receiver)`);
    p.resolve(msg.state ? { ...msg, state: fromRx(msg.state), ms } : { ...msg, ms });
  }

  request(cmd, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      if (this.proc.exitCode !== null || !this.proc.stdin.writable) return reject(new Error("receiver not running"));
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        log(this.name, `receiver never answered command #${id} (${timeoutMs / 1000} s)`);
        reject(new Error("receiver did not answer"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, sent: Date.now() });
      this.proc.stdin.write(`${JSON.stringify({ id, ...toRx(cmd) })}\n`);
    });
  }

  stop() {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

// ---------------------------------------------------------------- audio source

function ffmpegArgs(m) {
  const input = m.ffmpegInput
    ? m.ffmpegInput.map(String)
    : ["-f", "s16le", "-ar", String(RX_RATE), "-ac", "1", "-i", "pipe:0"];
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
const JITTER_FRAMES = 3; // audio arrives in chunks of a few frames; keep this much to ride through them
// Watchdog: sources produce audio continuously (silence included). If nothing comes out for this
// long, something hung without exiting (SDR driver, a pipe); kill it so the normal restart runs.
const STALL_MS = 8000;
const STARTUP_GRACE_MS = 20000;
const HEALTH_AUDIO_MS = 10000; // /health fails once a mapping has had no audio frames for this long

// Receiver mappings: `rxState` is the tuning to start receiver.py with; the returned
// object's `rx` is the running RxProcess (for /freq etc.).
function startSource(m, onExit, rxState = null) {
  const maxQueued = Math.max(JITTER_FRAMES + 2, Math.round(m.maxLatencyMs / FRAME_MS));
  const rx = m.receiver ? new RxProcess(m.name, m.receiver, rxState ?? m.receiver.default) : null;
  const ff = spawn(m.ffmpeg, ffmpegArgs(m), { stdio: [rx ? "pipe" : "ignore", "pipe", "pipe"] });
  if (rx) {
    ff.stdin.on("error", () => {}); // ffmpeg gone; its 'close' handles it
    rx.proc.stdout.pipe(ff.stdin);
    rx.proc.on("close", () => ff.kill());
  }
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

  const started = Date.now();
  let lastPkt = 0;
  const watchdog = setInterval(() => {
    const since = lastPkt ? Date.now() - lastPkt : Date.now() - started;
    if (since < (lastPkt ? m.stallMs ?? STALL_MS : STARTUP_GRACE_MS)) return;
    clearInterval(watchdog);
    log(m.name, `no audio for ${Math.round(since / 1000)} s (${rx ? "receiver" : "capture"} hung); restarting it`);
    rx?.stop();
    ff.kill();
  }, 1000);

  ff.stdout.pipe(demux);
  demux.on("data", (pkt) => {
    lastPkt = Date.now();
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
  let reported = false;
  const exit = (why) => {
    if (stopped || reported) return;
    reported = true;
    onExit(why);
  };
  ff.on("close", (code, sig) => {
    clearInterval(watchdog);
    out.push(null);
    rx?.stop();
    exit(`ffmpeg exited (${sig ?? code})`);
  });
  if (rx) rx.proc.on("close", (code) => exit(`receiver exited (${code})`));

  return {
    stream: out,
    rx,
    queued: () => queue.length + out.readableLength,
    lastPacketAt: () => lastPkt,
    stop() {
      stopped = true;
      clearInterval(watchdog);
      rx?.stop();
      ff.kill();
      out.destroy();
    },
  };
}

// ---------------------------------------------------------------- one bot per mapping

const NET_ERRORS = new Set(["EAI_AGAIN", "ENOTFOUND", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"]);
// Network trouble (retry) vs. everything else (fatal). Looks through fetch's error.cause chain.
function isNetworkError(e) {
  for (let x = e, i = 0; x && i < 5; x = x.cause, i++) if (NET_ERRORS.has(x.code)) return true;
  return false;
}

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
    this.rxState = m.receiver ? { ...m.receiver.default, ppm: m.receiver.ppm } : null; // survives receiver restarts
    this.idleTimer = null;
    this.scheduleTimer = null;
    this.client = null; // made in start(); a failed login leaves a client unusable, so each try gets a new one
    // Never pause for lack of listeners: keep draining the source so it stays live, and so
    // nothing piles up while the voice connection is reconnecting.
    this.player = createAudioPlayer({
      behaviors: { noSubscriber: NoSubscriberBehavior.Play, maxMissedFrames: Math.round(5000 / FRAME_MS) },
    });
    this.player.on("error", (e) => log(m.name, `player error: ${e.message}`));
    this.player.on(AudioPlayerStatus.Idle, () => this.scheduleSource("source ended"));
  }

  newClient() {
    this.client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
    this.client.once(Events.ClientReady, (c) => {
      log(this.m.name, `logged in as ${c.user.tag}`);
      this.startSource();
      this.join().catch((e) => this.rejoinLater(e.message));
      if (this.m.receiver) {
        this.registerCommands();
        this.runSchedule();
      }
    });
    this.client.on(Events.Error, (e) => log(this.m.name, `gateway error: ${e.message}`));
    if (this.m.receiver) {
      this.client.on(Events.InteractionCreate, (i) => this.onInteraction(i).catch((e) => log(this.m.name, `command error: ${e.message}`)));
    }
  }

  async start() {
    // At boot the network (DNS) can lag network-online.target: retry those here instead of
    // exiting. Anything else (bad token, disallowed intents) still exits so it gets noticed.
    for (let wait = 2000; ; wait = Math.min(wait * 2, 30_000)) {
      this.newClient();
      try {
        await this.client.login(this.m.token);
        return;
      } catch (e) {
        await this.client.destroy().catch(() => {});
        if (!isNetworkError(e)) throw e;
        log(this.m.name, `can't reach Discord (${e.code ?? e.message}); retrying login in ${wait / 1000}s`);
        await sleep(wait);
      }
    }
  }

  // ---- audio
  startSource() {
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.source?.stop();
    this.source = startSource(this.m, (why) => this.scheduleSource(why), this.rxState);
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

  // ---- receiver commands (slash commands in the voice channel's text chat)
  async registerCommands() {
    try {
      const guild = await this.client.guilds.fetch(this.guildId);
      await guild.commands.set(commandDefs()); // replaces any older command set
      log(this.m.name, "slash commands registered");
    } catch (e) {
      const hint = e.code === 50001 ? " (re-invite the bot with the applications.commands scope; see README)" : "";
      log(this.m.name, `could not register slash commands: ${e.message}${hint}`);
    }
  }

  async onInteraction(i) {
    if (i.guildId !== this.guildId || i.commandName !== SCANNER) return;
    if (i.isAutocomplete()) {
      await i.respond(suggest(this.m.receiver, i.options.getFocused()));
      return;
    }
    if (!i.isChatInputCommand()) return;
    if (i.channelId !== this.m.channelId) {
      await i.reply({ content: `Use this in <#${this.m.channelId}>.`, flags: MessageFlags.Ephemeral });
      return;
    }
    const text = i.options.getString("command") ?? "";
    const plan = scannerPlan(this.m.receiver, this.rxState, text);
    if (plan.help) {
      await i.reply({ content: helpText(this.m.receiver, this.rxState), flags: MessageFlags.Ephemeral });
      return;
    }
    if (plan.error) {
      log(this.m.name, `/scanner ${JSON.stringify(text)} by ${i.user.tag} refused: ${plan.error}`);
      await i.reply({ content: `⚠️ ${plan.error}`, flags: MessageFlags.Ephemeral });
      return;
    }
    // Changes are public (everyone in the channel sees who retuned it); status is just for you.
    await i.deferReply(plan.status ? { flags: MessageFlags.Ephemeral } : {});
    const rx = this.source?.rx;
    if (!rx) {
      await i.editReply("⚠️ The receiver is restarting; try again in a few seconds.");
      return;
    }
    let reply;
    try {
      const pending = rx.request(plan.status ? { cmd: "status" } : { cmd: "set", ...plan.set });
      // Normally answered in milliseconds; if not, say so and fill in the result when it comes.
      const slow = setTimeout(() => i.editReply("⏳ Sent to the receiver, waiting for it to confirm…").catch(() => {}), 2500);
      reply = await pending.finally(() => clearTimeout(slow));
    } catch (e) {
      await i.editReply(`⚠️ ${e.message}; try again in a few seconds.`);
      return;
    }
    this.keepState(reply.state);
    if (!reply.ok) {
      await i.editReply(`⚠️ ${reply.error}`);
      return;
    }
    if (!plan.status) {
      log(this.m.name, `/scanner ${text} by ${i.user.tag}: ${plain(reply.state)}`);
      this.armIdleRevert();
    }
    await i.editReply(describe(reply.state));
  }

  keepState(s) {
    if (s) this.rxState = { freq: s.freq, mode: s.mode, squelch: s.squelch, gain: s.gain, ppm: s.ppm };
  }

  // Optional: after idle_revert_min with no changes, go back to the default channel.
  // reset_schedule: back to the default at the configured times. Silent (log only).
  runSchedule() {
    const sched = this.m.receiver.resetSchedule;
    if (!sched) return;
    log(this.m.name, `scheduled resets (${sched.tz}): ${sched.at.join(" | ")}`);
    let lastFired = 0;
    const tick = () => {
      if (this.stopping) return;
      const now = new Date();
      const minute = Math.floor(now.getTime() / 60_000);
      if (minute !== lastFired && sched.due(now)) {
        lastFired = minute;
        this.scheduledReset();
      }
      this.scheduleTimer = setTimeout(tick, 60_000 - (now.getTime() % 60_000) + 500); // just after each minute
    };
    tick();
  }

  async scheduledReset() {
    const d = this.m.receiver.default;
    this.rxState = { ...this.rxState, ...d }; // also what a restart would come back on (keeps ppm)
    try {
      const reply = await this.source?.rx?.request({ cmd: "set", ...d });
      if (reply?.state) this.keepState(reply.state);
      log(this.m.name, `scheduled reset: ${reply?.ok ? plain(reply.state) : `failed (${reply?.error ?? "receiver not running"}); applies on restart`}`);
    } catch (e) {
      log(this.m.name, `scheduled reset: ${e.message}; applies on restart`);
    }
  }

  armIdleRevert() {
    const min = this.m.receiver.idleRevertMin;
    clearTimeout(this.idleTimer);
    if (!min) return;
    this.idleTimer = setTimeout(async () => {
      const d = this.m.receiver.default;
      const s = this.rxState;
      if (s.freq === d.freq && s.mode === d.mode && s.squelch === d.squelch && s.gain === d.gain) return;
      try {
        const reply = await this.source?.rx?.request({ cmd: "set", ...d });
        if (!reply?.ok) return;
        this.keepState(reply.state);
        log(this.m.name, `idle ${min} min: back to default`);
        const ch = await this.client.channels.fetch(this.m.channelId);
        await ch.send(`Idle for ${min} min, back to default. ${describe(reply.state)}`);
      } catch (e) {
        log(this.m.name, `idle revert: ${e.message}`);
      }
    }, min * 60_000);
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
    const what = this.m.receiver ? "receiver" : "custom input";
    log(this.m.name, `streaming ${what} -> #${ch.name}`);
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

  // ---- health: what GET /health reports for this mapping
  health(now = Date.now()) {
    const last = this.source?.lastPacketAt() ?? 0;
    const audioAgeS = last ? Math.round((now - last) / 100) / 10 : null;
    const checks = {
      discord: Boolean(this.client?.isReady()),
      voice: this.connection?.state.status === VoiceConnectionStatus.Ready,
      audio: last > 0 && now - last < HEALTH_AUDIO_MS,
    };
    if (this.m.receiver) checks.receiver = Boolean(this.source?.rx?.ready);
    const out = { name: this.m.name, ok: Object.values(checks).every(Boolean), ...checks, audio_age_s: audioAgeS };
    if (this.rxState) out.tuned = plain(this.rxState);
    return out;
  }

  async stop() {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    clearTimeout(this.rejoinTimer);
    clearTimeout(this.idleTimer);
    clearTimeout(this.scheduleTimer);
    this.source?.stop();
    this.player.stop(true);
    this.connection?.destroy();
    await this.client?.destroy();
  }
}

// ---------------------------------------------------------------- health check

// For an uptime monitor: GET /health -> 200 if every mapping is healthy, else 503. JSON body.
function healthReport(bridges, now = Date.now()) {
  const mappings = bridges.map((b) => b.health(now));
  return { ok: mappings.every((m) => m.ok), uptime_s: Math.round(process.uptime()), mappings };
}

function startHealthServer({ port, bind }, bridges) {
  const server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" }).end();
      return;
    }
    if (path !== "/health") {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("not found; try /health\n");
      return;
    }
    const r = healthReport(bridges);
    res.writeHead(r.ok ? 200 : 503, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(req.method === "HEAD" ? undefined : `${JSON.stringify(r)}\n`);
  });
  server.on("error", (e) => log("health", `health server: ${e.message}`));
  server.listen(port, bind, () => log("health", `GET http://${bind}:${port}/health`));
  return server;
}

// ---------------------------------------------------------------- systemd (Type=notify)

// Under systemd (NOTIFY_SOCKET set): READY=1 once everything is healthy, a live STATUS= line
// for `systemctl status`, and WATCHDOG=1 only while healthy, so a bot that is alive but stuck
// (out of voice, no audio) for WatchdogSec is restarted. Uses systemd-notify (NotifyAccess=all).
function systemdStatus(report) {
  const parts = report.mappings.map((m) => {
    if (m.ok) return `${m.name}: ${m.tuned ?? "streaming"}`;
    const down = ["discord", "voice", "receiver", "audio"].filter((k) => k in m && !m[k]);
    return `${m.name}: ${down.join(", ")} down`;
  });
  return `${report.ok ? "" : "DEGRADED: "}${parts.join(" | ")}`;
}

function startSystemdNotify(bridges, everyMs = 10_000) {
  if (!process.env.NOTIFY_SOCKET) return null;
  const send = (...a) => {
    const p = spawn("systemd-notify", a, { stdio: "ignore" });
    p.on("error", (e) => log("systemd", `systemd-notify: ${e.message}`));
  };
  let ready = false;
  let lastOk = null;
  let everOk = false;
  const tick = () => {
    const r = healthReport(bridges);
    const status = `STATUS=${systemdStatus(r)}`;
    if (r.ok && !ready) {
      ready = true;
      send("--ready", status);
    } else if (r.ok) send("WATCHDOG=1", status);
    else send(status);
    // Log transitions only; not-yet-healthy during start-up isn't news.
    if (r.ok && lastOk !== true) log("health", everOk ? "healthy again" : "healthy");
    if (!r.ok && lastOk === true) log("health", systemdStatus(r));
    if (r.ok) everOk = true;
    lastOk = r.ok;
  };
  const t = setInterval(tick, everyMs);
  setTimeout(tick, 2000);
  return { stop: () => clearInterval(t), stopping: () => send("STOPPING=1", "STATUS=leaving voice channels") };
}

// ---------------------------------------------------------------- main

async function main() {
  const args = process.argv.slice(2);
  const cfgPath = resolve(args.find((a) => !a.startsWith("-")) ?? resolve(HERE, "config.yaml"));

  const cfg = loadConfig(cfgPath);
  log("main", `config ${cfgPath}: ${cfg.mappings.length} mapping(s)`);
  const bridges = cfg.mappings.map((m) => new Bridge(m, cfg.guildId));

  let exiting = false;
  const shutdown = async (sig) => {
    if (exiting) return;
    exiting = true;
    log("main", `${sig}: leaving voice channels`);
    sd?.stop();
    sd?.stopping();
    await Promise.allSettled(bridges.map((b) => b.stop()));
    process.exit(0);
  };
  if (cfg.health) startHealthServer(cfg.health, bridges);
  const sd = startSystemdNotify(bridges);
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  // Stagger logins a little; a bad token stops the whole service so it's noticed.
  for (const b of bridges) {
    await b.start();
    await sleep(1000);
  }
}

export {
  commandDefs, describe, ffmpegArgs, healthReport, isNetworkError, systemdStatus, helpText, loadConfig, parseDb, parseFreq, parseMode,
  parseCron, parsePpm, parseScanner, parseSchedule, planCommand, RxProcess, scannerPlan, startSource, suggest, zonedParts,
};

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => {
    log("main", `fatal: ${e.message}`);
    process.exit(1);
  });
}
