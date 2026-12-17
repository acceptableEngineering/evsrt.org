"""Receiver DSP tests on synthesized IQ (no SDR, no SoapySDR needed).

    python -m unittest test/test_receiver.py      (from windows/discord-audio-bot)
"""
import io
import json
import os
import sys
import time
import unittest
from contextlib import redirect_stderr

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import receiver as R  # noqa: E402

FS = 3_000_000
N = int(FS * R.BLOCK_S)


def run(chan, mode, offset, level=-40.0, blocks=60, noise=-100.0):
    rng = np.random.default_rng(7)
    out = []
    for i in range(blocks):
        iq = R.synth(mode, offset, level, FS, i * N, N, rng, noise_dbfs=noise)
        out.append(chan.process(iq))
    return np.concatenate(out)


def dominant_hz(audio):
    a = audio[len(audio) // 2:]  # settled half
    spec = np.abs(np.fft.rfft(a * np.hanning(len(a))))
    return np.fft.rfftfreq(len(a), 1 / R.IF_RATE)[int(np.argmax(spec))]


def rms(a):
    return float(np.sqrt(np.mean(np.square(a[len(a) // 2:])))) if len(a) else 0.0


class DSP(unittest.TestCase):
    def chan(self, mode, offset=100_000, squelch=-66):
        c = R.Channel(FS, mode, squelch)
        c.set_offset(offset)
        return c

    def test_decimation_plan(self):
        self.assertEqual(R.decimation_plan(3e6), (25, 5))
        self.assertEqual(R.decimation_plan(6e6), (50, 5))
        with self.assertRaises(ValueError):
            R.decimation_plan(10e6)

    def test_output_rate(self):
        a = run(self.chan("fm"), "fm", 100_000, blocks=10)
        self.assertEqual(len(a), 10 * int(R.IF_RATE * R.BLOCK_S))

    def test_fm_tone(self):
        a = run(self.chan("fm"), "fm", 100_000)
        self.assertAlmostEqual(dominant_hz(a), 1000, delta=15)
        self.assertGreater(rms(a), 0.05)
        self.assertLess(np.max(np.abs(a)), 1.0)

    def test_am_tone(self):
        a = run(self.chan("am"), "am", 100_000)
        self.assertAlmostEqual(dominant_hz(a), 1000, delta=15)
        self.assertGreater(rms(a), 0.05)

    def test_usb_and_lsb_pick_their_own_side(self):
        usb = run(self.chan("usb"), "usb", 100_000)
        self.assertAlmostEqual(dominant_hz(usb), 1000, delta=15)
        wrong = run(self.chan("lsb"), "usb", 100_000)  # USB signal, LSB receiver
        # AGC lifts whatever is left, so compare tone purity, not level.
        spec = np.abs(np.fft.rfft(wrong[len(wrong) // 2:]))
        f = np.fft.rfftfreq(len(wrong) // 2 + len(wrong) % 2, 1 / R.IF_RATE)[: len(spec)]
        tone = spec[(f > 950) & (f < 1050)].max()
        self.assertLess(tone, 0.2 * spec.max() + 1e-9 if spec.max() > 0 else 1)
        lsb = run(self.chan("lsb"), "lsb", 100_000)
        self.assertAlmostEqual(dominant_hz(lsb), 1000, delta=15)

    def test_cw_carrier_on_dial_is_heard_at_pitch(self):
        a = run(self.chan("cw"), "cw", 100_000)
        self.assertAlmostEqual(dominant_hz(a), R.CW_PITCH, delta=15)
        self.assertGreater(rms(a), 0.05)

    def test_cw_filter_is_narrow(self):
        # A carrier 600 Hz up: USB passes it as a 600 Hz tone, the CW filter (+-250 Hz) cuts it.
        c = self.chan("cw", squelch=-150)
        run(c, "cw", 100_000 + 600, level=-40)
        self.assertLess(c.level_db(), -40 - 30)
        on = self.chan("cw", squelch=-150)
        run(on, "cw", 100_000, level=-40)
        self.assertAlmostEqual(on.level_db(), -40, delta=2)

    def test_off_channel_signal_is_rejected(self):
        c = self.chan("fm")
        a = run(c, "fm", 100_000 + 25_000)  # neighbour channel 25 kHz away
        self.assertFalse(c.open)
        self.assertLess(rms(a), 1e-4)

    def test_squelch_closed_on_noise_open_on_signal(self):
        c = self.chan("fm", squelch=-66)
        a = run(c, "none", 100_000, noise=-100)
        self.assertFalse(c.open)
        self.assertEqual(float(np.max(np.abs(a))), 0.0)
        run(c, "fm", 100_000, level=-50)
        self.assertTrue(c.open)
        self.assertAlmostEqual(c.level_db(), -50, delta=2)

    def test_squelch_hangs_then_closes(self):
        c = self.chan("fm", squelch=-66)
        run(c, "fm", 100_000, level=-50, blocks=20)
        run(c, "none", 100_000, blocks=5)   # 100 ms gap: still open (hang)
        self.assertTrue(c.open)
        run(c, "none", 100_000, blocks=20)  # 400 ms: closed
        self.assertFalse(c.open)

    def test_squelch_minus_150_is_always_open(self):
        c = self.chan("fm", squelch=-150)
        run(c, "none", 100_000, blocks=10)
        self.assertTrue(c.open)

    def test_fast_enough_for_real_time(self):
        c = self.chan("fm")
        iq = R.synth("fm", 100_000, -40, FS, 0, N, np.random.default_rng(1))
        t = time.perf_counter()
        for _ in range(50):  # 1 s of 3 MS/s
            c.process(iq)
        took = time.perf_counter() - t
        self.assertLess(took, 0.5, f"1 s of IQ took {took:.2f} s")


class Control(unittest.TestCase):
    def rx(self):
        src = R.SynthSource("fm@146.45", FS, 15)
        return R.Receiver(src, FS, 146.45e6, "fm", -66, 15, 530), src

    def test_small_retune_moves_mixer_only(self):
        rx, src = self.rx()
        center = src.center
        rx.tune(146.52e6)
        self.assertEqual(src.center, center)
        self.assertAlmostEqual(rx.chan.offset, 146.52e6 - center)
        rx.tune(446.0e6)
        self.assertEqual(src.center, 446.0e6 - R.TUNE_OFFSET)

    def test_set_and_status_round_trip(self):
        rx, _ = self.rx()
        err = io.StringIO()
        with redirect_stderr(err):
            R.handle(rx, json.dumps({"id": 1, "cmd": "set", "freq": 147.0e6, "mode": "am", "squelch": -80, "gain": 20}))
            R.handle(rx, json.dumps({"id": 2, "cmd": "set", "mode": "xyz"}))
            R.handle(rx, json.dumps({"id": 3, "cmd": "set", "gain": 99}))
            R.handle(rx, json.dumps({"id": 4, "cmd": "status"}))
        replies = [json.loads(line[3:]) for line in err.getvalue().splitlines() if line.startswith("@@ ")]
        self.assertTrue(replies[0]["ok"])
        self.assertEqual(replies[0]["state"]["mode"], "am")
        self.assertEqual(replies[0]["state"]["freq"], 147.0e6)
        self.assertEqual(replies[0]["state"]["squelch"], -80)
        self.assertFalse(replies[1]["ok"])
        self.assertIn("mode", replies[1]["error"])
        self.assertFalse(replies[2]["ok"])
        self.assertIn("gain", replies[2]["error"])
        self.assertEqual(replies[3]["state"]["gain"], 20)  # bad gain left the old value


class Calibration(unittest.TestCase):
    def test_ppm_correction_puts_usb_tone_back_on_pitch(self):
        """An SDR whose LO runs 3.4 ppm low (Mark's 146.45 USB case: ~500 Hz off)."""
        err = -3.4e-6
        freq = 146.45e6

        class Src:
            gain_range = (0, 45)
            center = 0.0

            def set_center(self, hz):
                self.center = hz

            def set_gain(self, db):
                pass

        def tone_hz(ppm):
            src = Src()
            rx = R.Receiver(src, FS, freq, "usb", -150, 15, 530, ppm=ppm)
            true_lo = src.center * (1 + err)
            rng = np.random.default_rng(3)
            out = [rx.chan.process(R.synth("usb", freq - true_lo, -40, FS, i * N, N, rng)) for i in range(60)]
            return dominant_hz(np.concatenate(out))

        self.assertGreater(abs(tone_hz(0) - 1000), 400)          # uncorrected: ~500 Hz off pitch
        self.assertAlmostEqual(tone_hz(3.4), 1000, delta=15)     # corrected

    def test_ppm_command(self):
        src = R.SynthSource("usb@146.45", FS, 15)
        rx = R.Receiver(src, FS, 146.45e6, "usb", -66, 15, 530)
        before = rx.chan.offset
        rx.apply({"ppm": 3.4})
        self.assertAlmostEqual(rx.chan.offset - before, src.center * 3.4e-6, places=3)
        self.assertEqual(rx.state()["ppm"], 3.4)
        with self.assertRaises(ValueError):
            rx.apply({"ppm": 500})


if __name__ == "__main__":
    unittest.main()
