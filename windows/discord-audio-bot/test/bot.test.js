// Runs on any OS with ffmpeg (uses a generated tone instead of a DirectShow device).
// No Discord connection: covers config validation and the capture -> Opus packet path.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ffmpegArgs, loadConfig, parseDshowDevices, startSource } from "../bot.js";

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
    'guild_id: "111111111111111111"\nmappings:\n  - name: a\n    device: "CABLE Output"\n    channel_id: "222222222222222222"\n    token_env: T_A_OK\n',
    "T_A_OK=abc\n",
  );
  const c = loadConfig(p);
  assert.equal(c.guildId, "111111111111111111");
  assert.equal(c.mappings[0].token, "abc");
  assert.equal(c.mappings[0].maxLatencyMs, 400);
});

test("config: two mappings sharing one bot token are rejected", () => {
  const m = (n, ch) => `  - name: ${n}\n    device: x\n    channel_id: "${ch}"\n    token_env: T_SHARED\n`;
  const p = writeCfg(`guild_id: "111111111111111111"\nmappings:\n${m("a", "222222222222222222")}${m("b", "333333333333333333")}`, "T_SHARED=abc\n");
  assert.throws(() => loadConfig(p), /own bot/);
});

test("config: missing token is a clear error", () => {
  const p = writeCfg('guild_id: "111111111111111111"\nmappings:\n  - device: x\n    channel_id: "222222222222222222"\n    token_env: T_NOPE_UNSET\n');
  assert.throws(() => loadConfig(p), /T_NOPE_UNSET is empty/);
});

test("ffmpeg args: dshow device, 20 ms Opus frames, optional gain", () => {
  const a = ffmpegArgs({ ...base, device: "CABLE Output (VB-Audio Virtual Cable)", gainDb: -3 });
  assert.ok(a.includes("audio=CABLE Output (VB-Audio Virtual Cable)"));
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

test("list-devices: parses dshow audio names and stable IDs, skips video", () => {
  const sample = [
    '[dshow @ 000001] "Integrated Camera" (video)',
    '[dshow @ 000001]   Alternative name "@device_pnp_\\\\?\\usb#vid_04f2"',
    '[dshow @ 000001] "CABLE Output (VB-Audio Virtual Cable)" (audio)',
    '[dshow @ 000001]   Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{ABC}"',
    '[dshow @ 000001] "Microphone (Realtek(R) Audio)" (audio)',
    "dummy: Immediate exit requested",
  ].join("\r\n");
  assert.deepEqual(parseDshowDevices(sample), [
    { name: "CABLE Output (VB-Audio Virtual Cable)", alt: "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{ABC}" },
    { name: "Microphone (Realtek(R) Audio)", alt: null },
  ]);
});
