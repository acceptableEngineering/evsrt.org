// Runs on any OS with ffmpeg (uses a generated tone instead of an SDR).
// No Discord connection: covers config validation and the capture -> Opus packet path.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  commandDefs, describe, ffmpegArgs, healthReport, isNetworkError, systemdStatus, helpText, loadConfig, parseDb, parseFreq, parseMode,
  parseCron, parseScanner, parseSchedule, planCommand, RxProcess, scannerPlan, startSource, suggest, zonedParts,
} from "../bot.js";

const tone = ["-re", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000"];
const base = { name: "t", ffmpeg: process.env.FFMPEG || "ffmpeg", gainDb: 0, bitrateKbps: 64 };

function writeCfg(yaml, env = "") {
  const d = mkdtempSync(join(tmpdir(), "dab-"));
  writeFileSync(join(d, "config.yaml"), yaml);
  if (env) writeFileSync(join(d, ".env"), env);
  return join(d, "config.yaml");
}

test("config: valid file loads, token comes from .env", () => {
  const p = writeCfg(
    'guild_id: "111111111111111111"\nmappings:\n  - name: a\n    ffmpeg_input: [x]\n    channel_id: "222222222222222222"\n    token_env: T_A_OK\n',
    "T_A_OK=abc\n",
  );
  const c = loadConfig(p);
  assert.equal(c.guildId, "111111111111111111");
  assert.equal(c.mappings[0].token, "abc");
  assert.equal(c.mappings[0].maxLatencyMs, 400);
});

test("config: two mappings sharing one bot token are rejected", () => {
  const m = (n, ch) => `  - name: ${n}\n    ffmpeg_input: [x]\n    channel_id: "${ch}"\n    token_env: T_SHARED\n`;
  const p = writeCfg(`guild_id: "111111111111111111"\nmappings:\n${m("a", "222222222222222222")}${m("b", "333333333333333333")}`, "T_SHARED=abc\n");
  assert.throws(() => loadConfig(p), /own bot/);
});

test("config: health_port is optional and validated", () => {
  const y = (extra) => `guild_id: "111111111111111111"\n${extra}mappings:\n  - name: a\n    ffmpeg_input: [x]\n    channel_id: "222222222222222222"\n    token_env: T_H\n`;
  assert.equal(loadConfig(writeCfg(y(""), "T_H=abc\n")).health, null);
  assert.deepEqual(loadConfig(writeCfg(y("health_port: 8089\n"), "T_H=abc\n")).health, { port: 8089, bind: "0.0.0.0" });
  assert.deepEqual(loadConfig(writeCfg(y('health_port: 8089\nhealth_bind: "127.0.0.1"\n'), "T_H=abc\n")).health, { port: 8089, bind: "127.0.0.1" });
  assert.throws(() => loadConfig(writeCfg(y("health_port: 99999\n"), "T_H=abc\n")), /health_port/);
});

test("health: ok only when every mapping is healthy", () => {
  const b = (h) => ({ health: () => h });
  const good = { name: "a", ok: true, discord: true, voice: true, audio: true, receiver: true, audio_age_s: 0 };
  const bad = { ...good, name: "b", ok: false, voice: false };
  assert.equal(healthReport([b(good)]).ok, true);
  const r = healthReport([b(good), b(bad)]);
  assert.equal(r.ok, false);
  assert.deepEqual(r.mappings.map((m) => m.name), ["a", "b"]);
});

test("systemd STATUS line: what's streaming, or which part is down", () => {
  const good = { name: "radio", ok: true, discord: true, voice: true, receiver: true, audio: true, tuned: "146.450 MHz FM" };
  assert.equal(systemdStatus({ ok: true, mappings: [good] }), "radio: 146.450 MHz FM");
  const bad = { ...good, ok: false, voice: false, audio: false };
  assert.equal(systemdStatus({ ok: false, mappings: [bad] }), "DEGRADED: radio: voice, audio down");
});

test("login: DNS/connect errors retry, a bad token doesn't", () => {
  assert.equal(isNetworkError(Object.assign(new Error("getaddrinfo EAI_AGAIN discord.com"), { code: "EAI_AGAIN" })), true);
  assert.equal(isNetworkError(new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "ENOTFOUND" }) })), true);
  assert.equal(isNetworkError(Object.assign(new Error("An invalid token was provided."), { code: "TokenInvalid" })), false);
});

test("config: missing token is a clear error", () => {
  const p = writeCfg('guild_id: "111111111111111111"\nmappings:\n  - ffmpeg_input: [x]\n    channel_id: "222222222222222222"\n    token_env: T_NOPE_UNSET\n');
  assert.throws(() => loadConfig(p), /T_NOPE_UNSET is empty/);
});

test("ffmpeg args: receiver PCM in, 20 ms Opus frames, optional gain", () => {
  const a = ffmpegArgs({ ...base, receiver: {}, gainDb: -3 });
  assert.equal(a[a.indexOf("-i") + 1], "pipe:0");
  assert.equal(a[a.indexOf("-frame_duration") + 1], "20");
  assert.equal(a[a.indexOf("-af") + 1], "volume=-3dB");
});

test("source: real-time input yields ~50 Opus packets/s (plus start-up burst)", async () => {
  const src = startSource({ ...base, ffmpegInput: tone, maxLatencyMs: 400 }, () => {});
  let n = 0;
  src.stream.on("data", () => n++);
  await new Promise((r) => setTimeout(r, 3000));
  src.stop();
  assert.ok(n > 120 && n < 200, `got ${n} packets in 3 s`);
});

test("source: unread backlog is capped at max_latency_ms (stays live)", async () => {
  const src = startSource({ ...base, ffmpegInput: tone, maxLatencyMs: 200 }, () => {});
  await new Promise((r) => setTimeout(r, 2500)); // nobody reading: ~125 packets produced
  const queued = src.queued();
  src.stop();
  assert.ok(queued <= 10, `queued ${queued} packets, cap is 10`);
});

test("source: ffmpeg failing reports exit", async () => {
  const why = await new Promise((r) => {
    startSource({ ...base, ffmpegInput: ["-f", "lavfi", "-i", "nonexistent_filter_xyz"], maxLatencyMs: 400 }, r);
  });
  assert.match(why, /ffmpeg exited/);
});

// ---------------------------------------------------------------- receiver mappings

const rxYaml = (extra = "") =>
  'guild_id: "111111111111111111"\nmappings:\n  - name: radio\n    channel_id: "222222222222222222"\n    token_env: T_RX\n    receiver:\n' +
  '      bands_mhz: [[144, 148], [420, 450], [7, 7.3]]\n' + extra;

test("config: receiver mapping gets defaults (146.45 FM, -66 dB)", () => {
  const c = loadConfig(writeCfg(rxYaml(), "T_RX=abc\n"));
  const r = c.mappings[0].receiver;
  assert.deepEqual(r.default, { freq: 146.45, mode: "fm", squelch: -66, gain: 15 });
  assert.equal(r.device, "driver=airspy");
  assert.equal(r.sampleRate, 3000000);
});

test("config: receiver default outside its bands is rejected", () => {
  assert.throws(() => loadConfig(writeCfg(rxYaml("      frequency_mhz: 162.55\n"), "T_RX=abc\n")), /not inside bands_mhz/);
});

test("config: sound-device mappings are rejected with a pointer to receiver:", () => {
  assert.throws(() => loadConfig(writeCfg(rxYaml().replace("    receiver:\n", "    device: x\n    receiver:\n"), "T_RX=abc\n")), /no longer supported/);
});

test("config: presets are validated (name, band, ssb resolved)", () => {
  const ok = loadConfig(writeCfg(rxYaml("      presets:\n        hangout: { frequency_mhz: 146.45, mode: fm }\n        forty: { frequency_mhz: 7.2, mode: ssb }\n"), "T_RX=abc\n"));
  assert.deepEqual(ok.mappings[0].receiver.presets.forty, { freq: 7.2, mode: "lsb" });
  assert.throws(() => loadConfig(writeCfg(rxYaml("      presets:\n        'bad name': { frequency_mhz: 146.45 }\n"), "T_RX=abc\n")), /letters, digits/);
  assert.throws(() => loadConfig(writeCfg(rxYaml("      presets:\n        air: { frequency_mhz: 121.5, mode: am }\n"), "T_RX=abc\n")), /not inside/);
});

test("commands: /freq, /mode ssb, /squelch, /preset, /reset", () => {
  const r = loadConfig(writeCfg(rxYaml("      presets:\n        uhf: { frequency_mhz: 446, mode: fm, squelch_db: -70 }\n"), "T_RX=abc\n")).mappings[0].receiver;
  const st = { ...r.default };
  assert.deepEqual(planCommand(r, st, "freq", { mhz: 146.52 }), { set: { freq: 146.52 } });
  assert.deepEqual(planCommand(r, st, "freq", { mhz: 446, mode: "ssb" }), { set: { freq: 446, mode: "usb" } });
  assert.match(planCommand(r, st, "freq", { mhz: 162.55 }).error, /outside the allowed bands/);
  assert.deepEqual(planCommand(r, { ...st, freq: 7.2 }, "mode", { mode: "ssb" }), { set: { mode: "lsb" } });
  assert.match(planCommand(r, st, "mode", { mode: "wfm" }).error, /isn't one I know/);
  assert.deepEqual(planCommand(r, st, "squelch", { db: "-80 dB" }), { set: { squelch: -80 } });
  assert.match(planCommand(r, st, "squelch", { db: "-200" }).error, /-150..0/);
  assert.match(planCommand(r, st, "freq", { mhz: "two meters" }).error, /try something like 146.45/);
  assert.deepEqual(planCommand(r, st, "preset", { name: "UHF" }), { set: { freq: 446, mode: "fm", squelch: -70 } });
  assert.match(planCommand(r, st, "preset", { name: "nope" }).error, /no preset/);
  assert.deepEqual(planCommand(r, st, "reset"), { set: r.default });
  assert.deepEqual(planCommand(r, st, "status"), { status: true });
});

test("/scanner: one command, bare = help, text parsed into commands", () => {
  const r = loadConfig(writeCfg(rxYaml("      presets:\n        hangout: { frequency_mhz: 146.45 }\n        weak-signal: { frequency_mhz: 144.2, mode: usb }\n"), "T_RX=abc\n")).mappings[0].receiver;
  const st = { ...r.default };
  assert.deepEqual(commandDefs().map((d) => d.name), ["scanner"]);
  assert.equal(commandDefs()[0].options[0].required, false);
  for (const s of ["", "  ", "help", "HELP", "h", "?"]) assert.deepEqual(parseScanner(r, s), { help: true }, s);
  const cases = [
    ["freq 146.52", { set: { freq: 146.52 } }],
    ["f 146.520", { set: { freq: 146.52 } }],
    ["/freq 146.52", { set: { freq: 146.52 } }],
    ["Freq 146.52 FM", { set: { freq: 146.52, mode: "fm" } }],
    ["freq 146.520 MHz narrow fm", { set: { freq: 146.52, mode: "fm" } }],
    ["freq 7.2 lower sideband", { set: { freq: 7.2, mode: "lsb" } }],
    ["freq 7.2 ssb", { set: { freq: 7.2, mode: "lsb" } }],
    ["146.52", { set: { freq: 146.52 } }],
    ["146.52 MHz", { set: { freq: 146.52 } }],
    ["146.52 am", { set: { freq: 146.52, mode: "am" } }],
    ["146520", { set: { freq: 146.52 } }],
    ["mode F.M.", { set: { mode: "fm" } }],
    ["mode Upper sideband", { set: { mode: "usb" } }],
    ["mode ssb", { set: { mode: "usb" } }],
    ["mode cw", { set: { mode: "cw" } }],
    ["freq 144.05 cw", { set: { freq: 144.05, mode: "cw" } }],
    ["squelch -66 dB", { set: { squelch: -66 } }],
    ["sq off", { set: { squelch: -150 } }],
    ["gain 20", { set: { gain: 20 } }],
    ["preset Weak-Signal", { set: { freq: 144.2, mode: "usb" } }],
    ["hangout", { set: { freq: 146.45, mode: "fm" } }],
    ["status", { status: true }],
    ["st", { status: true }],
    ["reset", { set: r.default }],
  ];
  for (const [text, want] of cases) assert.deepEqual(scannerPlan(r, st, text), want, text);
  assert.match(scannerPlan(r, st, "freq").error, /just `freq` with no value.*\/scanner freq 146\.52/);
  assert.match(scannerPlan(r, st, "squelch ").error, /\/scanner squelch -70/);
  assert.match(scannerPlan(r, st, "tune to 2m").error, /couldn't read/);
  assert.match(scannerPlan(r, st, "banana").error, /isn't a scanner command/);
  assert.match(scannerPlan(r, st, "162.55").error, /outside the allowed bands/);
  assert.match(scannerPlan(r, st, "mode wfm").error, /isn't one I know/);
  assert.match(scannerPlan(r, st, "preset nope").error, /no preset/);
});

test("/scanner: help text and autocomplete", () => {
  const r = loadConfig(writeCfg(rxYaml("      presets:\n        hangout: { frequency_mhz: 146.45 }\n"), "T_RX=abc\n")).mappings[0].receiver;
  const h = helpText(r, { ...r.default });
  assert.match(h, /\/scanner freq 146.52/);
  assert.match(h, /`hangout`/);
  assert.match(h, /144-148, 420-450, 7-7.3 MHz/);
  assert.match(h, /Now: 📻 146.450 MHz FM/);
  const v = (typed) => suggest(r, typed).map((c) => c.value);
  assert.deepEqual(v("s"), ["squelch ", "status"]);
  assert.deepEqual(v("h"), ["help", "hangout"]);
  assert.equal(v("").length, 9); // 8 command words + 1 preset
  assert.deepEqual(v("mode "), ["mode fm", "mode am", "mode ssb", "mode usb", "mode lsb", "mode cw"]);
  assert.deepEqual(v("mode u"), ["mode usb"]);
  assert.deepEqual(v("preset ha"), ["preset hangout"]);
  assert.deepEqual(v("freq 146.5"), ["freq 146.5"]);
  assert.equal(describe({ freq: 146.45, mode: "fm", squelch: -66, gain: 15 }), "📻 146.450 MHz FM · squelch -66 dB · gain 15 dB");
});

// End to end through receiver.py's synthesized source (needs Python with numpy + scipy).
const PY = process.env.PYTHON || "python3";
const hasPy = spawnSync(PY, ["-c", "import numpy, scipy"]).status === 0;

test("receiver: synth FM -> Opus packets in real time, retune and status over the control pipe", { skip: !hasPy && `${PY} with numpy+scipy not found (set PYTHON)` }, async () => {
  const c = loadConfig(writeCfg(rxYaml(`      python: ${JSON.stringify(PY)}\n      synth: fm@146.45@-50\n`), "T_RX=abc\n"));
  const m = { ...c.mappings[0], ffmpeg: base.ffmpeg };
  const src = startSource(m, () => {}, m.receiver.default);
  let n = 0;
  src.stream.on("data", () => n++);
  await new Promise((r) => setTimeout(r, 4000));
  const st = await src.rx.request({ cmd: "status" });
  assert.equal(st.ok, true);
  assert.equal(st.state.freq, 146.45);
  assert.equal(st.state.open, true, `level ${st.state.level}`);
  const set = await src.rx.request({ cmd: "set", freq: 146.52, mode: "am", squelch: -80 });
  assert.equal(set.ok, true);
  assert.deepEqual([set.state.freq, set.state.mode, set.state.squelch], [146.52, "am", -80]);
  const bad = await src.rx.request({ cmd: "set", gain: 99 });
  assert.equal(bad.ok, false);
  src.stop();
  assert.ok(n > 100, `got ${n} packets`);
});

test("parsing: frequencies as people type them", () => {
  for (const s of ["146.45", "146.450", " 146.45 ", "146.45MHz", "146.45 mhz", "146,45", "146,450", "146450", "146450 kHz", "146450k", "146450000", "146,450,000", "146450000 Hz", 146.45]) {
    assert.equal(parseFreq(s), 146.45, String(s));
  }
  assert.equal(parseFreq("1.2 GHz"), 1200);
  assert.equal(parseFreq(".5"), 0.5);
  for (const s of ["", "abc", "146.45.1", "-146", "146 45", "0"]) assert.throws(() => parseFreq(s), /frequency/, s);
});

test("parsing: modes as people type them", () => {
  for (const s of ["fm", "FM", "F.M.", "f m", "nfm", "NFM", "Narrow FM", "fm "]) assert.equal(parseMode(s, 146.45), "fm", s);
  for (const s of ["am", "A.M.", "AM"]) assert.equal(parseMode(s, 121.5), "am", s);
  assert.equal(parseMode("SSB", 7.2), "lsb");
  assert.equal(parseMode("s.s.b.", 144.2), "usb");
  assert.equal(parseMode("Upper sideband", 7.2), "usb");
  assert.equal(parseMode("LSB", 144.2), "lsb");
  for (const s of ["cw", "CW", "C.W.", "morse"]) assert.equal(parseMode(s, 7.03), "cw", s);
  for (const s of ["wfm", "", "dmr"]) assert.throws(() => parseMode(s, 146.45), /isn't one I know/, s);
});

test("parsing: dB values", () => {
  for (const s of ["-66", "-66 dB", "-66dB", "\u221266", "66", "+66", -66]) assert.equal(parseDb(s, "squelch"), -66, String(s));
  assert.equal(parseDb("off", "squelch"), -150);
  assert.equal(parseDb("Open", "squelch"), -150);
  assert.equal(parseDb("0", "squelch") === 0, true);
  assert.throws(() => parseDb("-151", "squelch"), /-150..0/);
  assert.throws(() => parseDb("loud", "squelch"), /try -66/);
  assert.equal(parseDb("15 dB", "gain"), 15);
  assert.equal(parseDb("7.5", "gain"), 7.5);
  assert.throws(() => parseDb("-3", "gain"), /0 dB or more/);
  assert.throws(() => parseDb("off", "gain"), /try 15/);
});

test("config: frequency and mode in the YAML are parsed leniently too", () => {
  const r = loadConfig(writeCfg(rxYaml('      frequency_mhz: "146.450"\n      mode: F.M.\n      squelch_db: "-66 dB"\n'), "T_RX=abc\n")).mappings[0].receiver;
  assert.deepEqual(r.default, { freq: 146.45, mode: "fm", squelch: -66, gain: 15 });
});

test("config.example.yaml loads (placeholders, tokens from env)", () => {
  process.env.BOT_RADIO = "t3";
  const c = loadConfig(new URL("../config.example.yaml", import.meta.url).pathname);
  const r = c.mappings.find((m) => m.receiver).receiver;
  assert.deepEqual(r.default, { freq: 146.45, mode: "fm", squelch: -66, gain: 15 });
  assert.deepEqual(r.presets["weak-signal"], { freq: 144.2, mode: "usb", squelch: -150 });
});

// ---------------------------------------------------------------- scheduled resets

test("schedule: midnight PT daily + 8 pm PT on the 1st and 3rd Sunday (DST-aware)", () => {
  const s = parseSchedule({ timezone: "America/Los_Angeles", at: ["0 0 * * *", "0 20 * * SUN#1,SUN#3"] }, "x");
  const due = (iso) => s.due(new Date(iso));
  // Midnight PT: 08:00 UTC in winter (PST), 07:00 UTC in summer (PDT).
  assert.equal(due("2026-12-17T08:00:30Z"), true);
  assert.equal(due("2026-12-17T08:01:00Z"), false);
  assert.equal(due("2026-12-17T00:00:00Z"), false); // UTC midnight is 4 pm PT
  assert.equal(due("2026-07-10T07:00:00Z"), true);
  // December 2026 Sundays: 6th (1st), 13th (2nd), 20th (3rd), 27th (4th). 8 pm PST = 04:00 UTC next day.
  assert.equal(due("2026-12-07T04:00:00Z"), true);
  assert.equal(due("2026-12-14T04:00:00Z"), false);
  assert.equal(due("2026-12-21T04:00:00Z"), true);
  assert.equal(due("2026-12-28T04:00:00Z"), false);
  assert.equal(due("2026-12-07T05:00:00Z"), false); // 9 pm
  // July 2026 Sundays: 5th (1st), 19th (3rd). 8 pm PDT = 03:00 UTC next day.
  assert.equal(due("2026-07-06T03:00:00Z"), true);
  assert.equal(due("2026-07-20T03:00:00Z"), true);
  assert.equal(due("2026-07-13T03:00:00Z"), false);
});

test("schedule: cron fields, names, steps, and config errors", () => {
  const at = (expr, p) => parseCron(expr)({ minute: 0, hour: 0, day: 1, month: 1, weekday: 0, ...p });
  assert.equal(at("*/15 * * * *", { minute: 45 }), true);
  assert.equal(at("*/15 * * * *", { minute: 50 }), false);
  assert.equal(at("0 9-17 * * MON-FRI", { hour: 12, weekday: 3 }), true);
  assert.equal(at("0 9-17 * * MON-FRI", { hour: 12, weekday: 6 }), false);
  assert.equal(at("0 0 1 JAN,jul *", { month: 7 }), true);
  assert.equal(at("0 0 * * 7", { weekday: 0 }), true); // 7 = Sunday too
  assert.equal(at("0 0 15 * MON", { day: 15, weekday: 2 }), true); // both day fields: either matches
  assert.equal(zonedParts(new Date("2026-12-16T20:52:00Z"), "America/Los_Angeles").hour, 12);
  for (const bad of ["0 0 * *", "61 * * * *", "0 0 * * FUNDAY", "0 0 * * SUN#6", "x y z a b"]) {
    assert.throws(() => parseCron(bad), Error, bad);
  }
  assert.throws(() => parseSchedule({ timezone: "Mars/Olympus", at: ["0 0 * * *"] }, "r"), /unknown time zone/);
  assert.throws(() => parseSchedule({ at: [] }, "r"), /list of cron times/);
  const c = loadConfig(writeCfg(rxYaml('      reset_schedule:\n        timezone: America/Los_Angeles\n        at: ["0 0 * * *", "0 20 * * SUN#1,SUN#3"]\n'), "T_RX=abc\n"));
  assert.equal(c.mappings[0].receiver.resetSchedule.at.length, 2);
  assert.equal(loadConfig(writeCfg(rxYaml(), "T_RX=abc\n")).mappings[0].receiver.resetSchedule, null);
});

test("watchdog: a receiver that hangs (no exit) is killed so the source restarts", { skip: !hasPy && "no python" }, async () => {
  const c = loadConfig(writeCfg(rxYaml(`      python: ${JSON.stringify(PY)}\n      synth: fm@146.45@-50@2\n`), "T_RX=abc\n"));
  const m = { ...c.mappings[0], ffmpeg: base.ffmpeg, stallMs: 1500 };
  const t0 = Date.now();
  const why = await new Promise((r) => startSource(m, r, m.receiver.default));
  assert.match(why, /exited/);
  const took = Date.now() - t0;
  assert.ok(took > 2500 && took < 9000, `restart after ${took} ms`);
});

test("receiver replies are found even with SoapySDR status characters glued on (OOOO@@ ...)", async () => {
  const fake = { name: "t", pending: new Map() };
  const got = new Promise((resolve) => fake.pending.set(3, { resolve, reject() {}, timer: null, sent: Date.now() }));
  RxProcess.prototype.onLine.call(fake, 'OOOOOOOO@@ {"id": 3, "ok": true, "state": {"freq": 446000000.0, "mode": "fm", "squelch": -66.0, "gain": 15.0, "level": -86.1, "open": false}, "queued_ms": 15}');
  const r = await got;
  assert.equal(r.ok, true);
  assert.equal(r.state.freq, 446);
  assert.equal(fake.pending.size, 0);
});

test("ppm calibration: config only (not a /scanner command), shown in status", () => {
  const r = loadConfig(writeCfg(rxYaml("      ppm: 3.4\n"), "T_RX=abc\n")).mappings[0].receiver;
  assert.equal(r.ppm, 3.4);
  const st = { ...r.default, ppm: 3.4 };
  assert.match(scannerPlan(r, st, "ppm 2.5").error, /isn't a scanner command/);
  assert.equal("ppm" in scannerPlan(r, st, "reset").set, false);
  assert.match(describe({ freq: 146.45, mode: "usb", squelch: -66, gain: 15, ppm: 3.4 }), /\+3.4 ppm/);
  assert.throws(() => loadConfig(writeCfg(rxYaml("      ppm: 900\n"), "T_RX=abc\n")), /ppm/);
});
