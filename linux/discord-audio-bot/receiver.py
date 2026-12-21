#!/usr/bin/env python3
"""receiver.py: headless analog receiver for discord-audio-bot.

Opens an SDR through SoapySDR (Airspy Mini by default), demodulates one channel
(FM / AM / USB / LSB / CW) with a power squelch, and writes the audio to stdout as raw
16-bit little-endian mono PCM at 24 kHz. bot.js starts it, pipes the audio into
the same Opus encoder the device mappings use, and retunes it live.

Control (from bot.js): one JSON object per line on stdin.
    {"id": 1, "cmd": "set", "freq": 146450000, "mode": "fm", "squelch": -66, "gain": 15}
    {"id": 2, "cmd": "status"}
Replies and events go to stderr, one per line, prefixed with "@@ ":
    @@ {"id": 1, "ok": true, "state": {...}}
    @@ {"ready": true, "state": {...}}         once the SDR is streaming
    @@ {"fatal": "..."}                         then exit code 2
Any other stderr line is a log message. stdin closing means the bot is gone:
the receiver exits so it never holds the SDR as an orphan.

    python3 receiver.py --probe                     list SDRs SoapySDR can see
    python3 receiver.py --freq 146.45 --mode fm     run (see --help)

Needs numpy, scipy and the SoapySDR Python bindings with the Airspy module. On Debian:
apt install python3-numpy python3-scipy python3-soapysdr soapysdr-module-airspy
Tests: python3 -m unittest test/test_receiver.py
(no SDR needed; they use synthesized IQ).
"""
import argparse
import json
import math
import queue
import sys
import threading
import time

import numpy as np
from scipy import signal

IF_RATE = 24_000          # complex channel rate, and the audio rate written to stdout
BLOCK_S = 0.02            # 20 ms per processing block (matches Discord's frame size)
TUNE_OFFSET = 100_000     # keep the channel 100 kHz off the hardware centre (away from DC/IQ spurs)
MODES = ("fm", "am", "usb", "lsb", "cw")
CW_PITCH = 700            # Hz: a CW carrier on the dial frequency is heard as this tone
FM_DEVIATION = 5_000      # amateur / land-mobile NBFM peak deviation; sets the audio level
SQUELCH_HYST_DB = 3.0     # close only once the level falls this far below the threshold
SQUELCH_HANG_S = 0.3      # ... and stays there this long (no chopping between syllables)
LEVEL_WINDOW = 50         # blocks of signal level kept for /status (1 s)


def log(msg):
    print(msg, file=sys.stderr, flush=True)


def emit(obj):
    # Leading newline: SoapySDR writes bare "O"/"U" status characters to stderr with no newline,
    # which would otherwise glue onto the start of this line. bot.js also finds "@@ " mid-line.
    print("\n@@ " + json.dumps(obj), file=sys.stderr, flush=True)


# --------------------------------------------------------------------------- DSP

class FirDecimator:
    """Stateful FIR filter + decimate-by-D for streams of complex samples."""

    def __init__(self, taps, decim):
        self.h = np.asarray(taps[::-1], dtype=np.complex64 if np.iscomplexobj(taps) else np.float32)
        self.d = decim
        self.hist = np.zeros(len(taps) - 1, dtype=np.complex64)
        self.next = 0  # start index (in hist+block) of the window for the next output

    def __call__(self, x):
        buf = np.concatenate((self.hist, x.astype(np.complex64, copy=False)))
        L = len(self.h)
        win = np.lib.stride_tricks.sliding_window_view(buf, L)[self.next::self.d]
        y = win @ self.h
        consumed = self.next + len(win) * self.d
        self.hist = buf[len(buf) - (L - 1):]
        self.next = consumed - (len(buf) - (L - 1))
        return y.astype(np.complex64, copy=False)


def lowpass(numtaps, cutoff_hz, fs):
    return signal.firwin(numtaps, cutoff_hz, fs=fs).astype(np.float32)


def decimation_plan(fs):
    """fs -> IF_RATE in two integer stages: (D1, D2)."""
    total = fs / IF_RATE
    if abs(total - round(total)) > 1e-9 or round(total) < 2:
        raise ValueError(f"sample rate {fs:g} is not an integer multiple of {IF_RATE} (Airspy Mini: 3000000 or 6000000)")
    total = int(round(total))
    for d2 in (5, 4, 3, 2):
        if total % d2 == 0 and total // d2 >= 2:
            return total // d2, d2
    return total, 1


class Channel:
    """Everything between the SDR's IQ and the audio: mixer, decimation, channel
    filter, squelch, demodulator, audio filtering and AGC. Pure numpy/scipy, so it
    is unit-tested with synthesized IQ."""

    def __init__(self, fs, mode="fm", squelch_db=-66.0, deemph_us=530.0):
        self.fs = float(fs)
        d1, d2 = decimation_plan(self.fs)
        r1 = self.fs / d1
        # Stage 1 at full rate: keep +-20 kHz clean, everything that would alias into it gone.
        n1, beta = signal.kaiserord(60, (r1 / 2 - 20_000) / (self.fs / 2))
        self.stage1 = FirDecimator(signal.firwin(n1 | 1, 20_000, window=("kaiser", beta), fs=self.fs).astype(np.float32), d1)
        self.stage2 = FirDecimator(lowpass(8 * d2 * 4 + 1, 10_500, r1), d2) if d2 > 1 else None
        self.offset = 0.0     # Hz, channel position relative to the hardware centre
        self._nco, self._nco_key = None, None
        self.phase = 0.0
        self.deemph_us = float(deemph_us)
        self.squelch_db = float(squelch_db)
        self.open = False
        self.below_since = None
        self.gate_gain = 0.0
        self.levels = []
        self.set_mode(mode)

    # -- settings
    def set_mode(self, mode):
        if mode not in MODES:
            raise ValueError(f"mode must be one of {', '.join(MODES)}")
        self.mode = mode
        fs = IF_RATE
        if mode == "fm":
            taps = lowpass(97, 8_000, fs)
        elif mode == "am":
            taps = lowpass(129, 5_000, fs)
        elif mode == "cw":
            # 500 Hz wide, centred on the carrier; the BFO in demod() puts it at CW_PITCH.
            taps = lowpass(385, 250, fs)
        else:
            # Complex band-pass, 250..3050 Hz on one side of the carrier only.
            n = np.arange(161) - 80
            base = signal.firwin(161, 1_400, fs=fs)
            shift = 1_650 if mode == "usb" else -1_650
            taps = (base * np.exp(2j * np.pi * shift * n / fs)).astype(np.complex64)
        self.chan_taps = taps
        self.chan_zi = np.zeros(len(taps) - 1, dtype=np.complex64)
        # Audio: 300-3000 Hz band-pass for FM (drops CTCSS/DCS tones), 100-3500 Hz for AM, 200-3000 for SSB.
        lo, hi = {"fm": (300, 3_000), "am": (100, 3_500), "cw": (CW_PITCH - 250, CW_PITCH + 250)}.get(mode, (200, 3_000))
        self.audio_sos = signal.butter(4, [lo, hi], btype="bandpass", fs=fs, output="sos")
        self.audio_zi = signal.sosfilt_zi(self.audio_sos) * 0.0
        if mode == "fm" and self.deemph_us > 0:
            # Single-pole de-emphasis (TIA-603 pre-emphasis corner ~300 Hz = 530 us).
            a = math.exp(-1.0 / (fs * self.deemph_us * 1e-6))
            self.deemph = ([1 - a], [1, -a])
        else:
            self.deemph = None
        self.deemph_zi = np.zeros(1)
        self.prev = np.complex64(0)
        self.bfo_phase = 0.0
        self.agc = None  # set from the first block, then fast attack / slow release

    def set_offset(self, hz):
        self.offset = float(hz)

    # -- processing
    def level_db(self):
        return max(self.levels) if self.levels else -200.0

    def process(self, iq):
        """iq: complex64 block at fs. Returns float32 audio (-1..1) at IF_RATE."""
        n = len(iq)
        if self.offset:
            # Mixer: a cached unit-phasor table for this block length, rotated by the running phase.
            step = -2 * np.pi * self.offset / self.fs
            if self._nco_key != (step, n):
                self._nco = np.exp(1j * step * np.arange(n)).astype(np.complex64)
                self._nco_key = (step, n)
            iq = iq * (self._nco * np.complex64(np.exp(1j * self.phase)))
            self.phase = float((self.phase + step * n) % (2 * np.pi))
        x = self.stage1(iq)
        if self.stage2:
            x = self.stage2(x)
        x, self.chan_zi = signal.lfilter(self.chan_taps, [1.0], x, zi=self.chan_zi)
        x = x.astype(np.complex64)
        if not len(x):
            return np.zeros(0, np.float32)

        power = float(np.mean(np.abs(x) ** 2))
        level = 10 * math.log10(power + 1e-20)
        self.levels.append(level)
        del self.levels[:-LEVEL_WINDOW]

        audio = self.demod(x)
        audio, self.audio_zi = signal.sosfilt(self.audio_sos, audio, zi=self.audio_zi)
        if self.mode != "fm":
            audio = self.apply_agc(audio)
        return self.gate(audio.astype(np.float32), level)

    def demod(self, x):
        if self.mode == "fm":
            prev = np.concatenate(([self.prev], x[:-1]))
            self.prev = x[-1]
            d = np.angle(x * np.conj(prev)) * (IF_RATE / (2 * np.pi * FM_DEVIATION))
            if self.deemph:
                d, self.deemph_zi = signal.lfilter(*self.deemph, d, zi=self.deemph_zi)
                d = d * 3.0  # the de-emphasis filter costs ~10 dB at mid-band; give it back
            return d * 0.5
        if self.mode == "am":
            return np.abs(x).astype(np.float64)
        if self.mode == "cw":
            # BFO: shift the (filtered, near-0 Hz) carrier up to CW_PITCH, then take the real part.
            step = 2 * np.pi * CW_PITCH / IF_RATE
            bfo = np.exp(1j * (self.bfo_phase + step * np.arange(len(x))))
            self.bfo_phase = float((self.bfo_phase + step * len(x)) % (2 * np.pi))
            return np.real(x * bfo).astype(np.float64)
        return np.real(x).astype(np.float64)

    def apply_agc(self, a):
        """Peak AGC for AM/SSB/CW: fast attack, ~6 dB/s release, ramped per block (no clicks)."""
        peak = float(np.max(np.abs(a))) if len(a) else 0.0
        target, max_gain = 0.5, 10 ** (90 / 20)
        if self.agc is None:
            self.agc = min(target / max(peak, 1e-12), max_gain)
        if peak * self.agc > target:
            want = target / max(peak, 1e-12)
        else:
            want = min(self.agc * 10 ** (6 * BLOCK_S / 20), max_gain, target / max(peak, 1e-12))
        ramp = np.linspace(self.agc, want, len(a), endpoint=False)
        self.agc = want
        return a * ramp

    def gate(self, a, level):
        now_open = self.open
        if level >= self.squelch_db:
            now_open, self.below_since = True, None
        elif self.open and level < self.squelch_db - SQUELCH_HYST_DB:
            self.below_since = self.below_since or 0.0
            self.below_since += BLOCK_S
            if self.below_since >= SQUELCH_HANG_S:
                now_open, self.below_since = False, None
        elif self.open:
            self.below_since = None
        self.open = now_open
        want = 1.0 if now_open else 0.0
        ramp = np.linspace(self.gate_gain, want, len(a), endpoint=False, dtype=np.float32)
        self.gate_gain = want
        return a * ramp


# --------------------------------------------------------------------------- sources

class SoapySource:
    def __init__(self, args, fs, gain):
        import SoapySDR  # python3-soapysdr; imported here so --help and tests work without it
        from SoapySDR import SOAPY_SDR_CF32, SOAPY_SDR_RX
        self.S, self.RX = SoapySDR, SOAPY_SDR_RX
        self.dev = SoapySDR.Device(args)
        rates = [float(r) for r in self.dev.listSampleRates(SOAPY_SDR_RX, 0)]
        if rates and float(fs) not in rates:
            raise ValueError(f"sample rate {fs:g} not supported; this SDR offers {', '.join(f'{r:g}' for r in rates)}")
        self.dev.setSampleRate(SOAPY_SDR_RX, 0, float(fs))
        if self.dev.hasGainMode(SOAPY_SDR_RX, 0):
            self.dev.setGainMode(SOAPY_SDR_RX, 0, False)
        r = self.dev.getGainRange(SOAPY_SDR_RX, 0)
        self.gain_range = (r.minimum(), r.maximum())
        self.set_gain(gain)
        # More driver-side buffering than the default so a brief stall (scheduling, GC)
        # doesn't drop samples. Unknown keys are ignored by other drivers.
        try:
            self.stream = self.dev.setupStream(SOAPY_SDR_RX, SOAPY_SDR_CF32, [0], {"buffers": "64"})
        except Exception:
            self.stream = self.dev.setupStream(SOAPY_SDR_RX, SOAPY_SDR_CF32)
        self.dev.activateStream(self.stream)
        self.n = int(round(fs * BLOCK_S))
        self.buf = np.zeros(self.n, np.complex64)
        self.overflows = 0

    def set_center(self, hz):
        self.dev.setFrequency(self.RX, 0, float(hz))

    def set_gain(self, db):
        lo, hi = self.gain_range
        if not lo <= db <= hi:
            raise ValueError(f"gain must be {lo:g}..{hi:g} dB on this SDR")
        self.dev.setGain(self.RX, 0, float(db))

    def read(self):
        got = 0
        while got < self.n:
            sr = self.dev.readStream(self.stream, [self.buf[got:]], self.n - got, timeoutUs=1_000_000)
            if sr.ret > 0:
                got += sr.ret
            elif sr.ret == -4:  # SOAPY_SDR_OVERFLOW: we fell behind; samples were lost, carry on
                self.overflows += 1
                if self.overflows in (1, 10, 100) or self.overflows % 1000 == 0:
                    # SoapySDR already printed a bare "O"; start a fresh line after it
                    log(f"\nSDR overflow #{self.overflows} (samples dropped: CPU too slow or USB busy)")
            elif sr.ret == -1:  # timeout
                raise RuntimeError("SDR stopped delivering samples")
            else:
                raise RuntimeError(f"readStream error {sr.ret}")
        return self.buf.copy()

    def close(self):
        try:
            self.dev.deactivateStream(self.stream)
            self.dev.closeStream(self.stream)
        except Exception:
            pass


class SynthSource:
    """Test source: a carrier at an absolute frequency, modulated with a 1 kHz tone,
    plus noise, paced in real time like hardware. --synth MODE@MHZ[@DBFS]."""

    def __init__(self, spec, fs, gain):
        parts = spec.split("@")
        self.mode, self.freq = parts[0], float(parts[1]) * 1e6
        self.level = float(parts[2]) if len(parts) > 2 else -40.0
        self.stall_after = float(parts[3]) if len(parts) > 3 else None  # tests: hang after N s
        self.fs = fs
        self.n = int(round(fs * BLOCK_S))
        self.t = 0
        self.center = 0.0
        self.gain_range = (0.0, 45.0)
        self.rng = np.random.default_rng(1)
        self.t0 = None

    def set_center(self, hz):
        self.center = float(hz)

    def set_gain(self, db):
        if not 0 <= db <= 45:
            raise ValueError("gain must be 0..45 dB on this SDR")

    def read(self):
        if self.t0 is None:
            self.t0 = time.monotonic()
        if self.stall_after is not None and time.monotonic() - self.t0 > self.stall_after:
            time.sleep(3600)  # simulate a hung SDR driver
        due = self.t0 + (self.t + self.n) / self.fs
        delay = due - time.monotonic()
        if delay > 0:
            time.sleep(delay)
        iq = synth(self.mode, self.freq - self.center, self.level, self.fs, self.t, self.n, self.rng)
        self.t += self.n
        return iq

    def close(self):
        pass


def synth(mode, offset_hz, level_dbfs, fs, t0, n, rng, tone=1_000.0, noise_dbfs=-100.0):
    """Synthesize one block of IQ: `mode` carrier at offset_hz (relative to centre)."""
    t = (t0 + np.arange(n)) / fs
    amp = 10 ** (level_dbfs / 20)
    if mode == "fm":
        phase = 2 * np.pi * offset_hz * t + (3_000 / tone) * np.sin(2 * np.pi * tone * t)
        sig = amp * np.exp(1j * phase)
    elif mode == "am":
        sig = amp * (1 + 0.5 * np.sin(2 * np.pi * tone * t)) * np.exp(2j * np.pi * offset_hz * t)
    elif mode == "usb":
        sig = amp * np.exp(2j * np.pi * (offset_hz + tone) * t)
    elif mode == "lsb":
        sig = amp * np.exp(2j * np.pi * (offset_hz - tone) * t)
    elif mode == "cw":
        sig = amp * np.exp(2j * np.pi * offset_hz * t)  # key-down carrier on the dial frequency
    elif mode == "none":
        sig = np.zeros(n)
    else:
        raise ValueError(mode)
    noise_amp = 10 ** (noise_dbfs / 20) * math.sqrt(fs / IF_RATE)  # noise_dbfs measured in the channel
    noise = noise_amp * (rng.standard_normal(n) + 1j * rng.standard_normal(n)) / math.sqrt(2)
    return (sig + noise).astype(np.complex64)


# --------------------------------------------------------------------------- receiver

class Receiver:
    def __init__(self, source, fs, freq, mode, squelch, gain, deemph_us, ppm=0.0):
        self.src = source
        self.fs = fs
        self.ppm = float(ppm)  # SDR frequency correction: + = the SDR listens low, tune it up
        self.chan = Channel(fs, mode, squelch, deemph_us)
        self.freq = None
        self.center = None
        self.gain = gain
        self.tune(freq)

    def tune(self, freq):
        freq = float(freq)
        # Small moves stay inside the captured band: shift the mixer only, no PLL relock.
        reach = self.fs / 2 - 60_000
        if self.center is None or abs(freq - self.center) > reach:
            self.center = freq - TUNE_OFFSET
            self.src.set_center(self.center)
        # The SDR's crystal error shifts where the hardware centre really is: a +ppm correction
        # means it actually sits ppm low, so the wanted signal is that much higher in the IQ.
        true_center = self.center * (1 - self.ppm * 1e-6)
        self.chan.set_offset(freq - true_center)
        self.freq = freq

    def apply(self, msg):
        if "gain" in msg and msg["gain"] is not None:
            g = float(msg["gain"])
            self.src.set_gain(g)
            self.gain = g
        if msg.get("mode") is not None and msg["mode"] != self.chan.mode:
            self.chan.set_mode(str(msg["mode"]))
        if msg.get("squelch") is not None:
            self.chan.squelch_db = float(msg["squelch"])
        if msg.get("ppm") is not None:
            ppm = float(msg["ppm"])
            if not -200 <= ppm <= 200:
                raise ValueError("ppm must be -200..200")
            self.ppm = ppm
            if msg.get("freq") is None:
                self.tune(self.freq)
        if msg.get("freq") is not None:
            self.tune(msg["freq"])

    def state(self):
        return {
            "freq": self.freq,
            "mode": self.chan.mode,
            "squelch": self.chan.squelch_db,
            "gain": self.gain,
            "gain_range": list(self.src.gain_range),
            "ppm": self.ppm,
            "level": round(self.chan.level_db(), 1),
            "open": self.chan.open,
        }


def control_reader(q):
    # readline() on the binary stream: returns each line as soon as it arrives, no read-ahead.
    stdin = sys.stdin.buffer
    while True:
        raw = stdin.readline()
        if not raw:
            break
        line = raw.decode("utf-8", "replace").strip()
        if line:
            q.put((time.monotonic(), line))
    q.put(None)  # EOF: the bot is gone


def handle(rx, line, received=None):
    try:
        msg = json.loads(line)
    except ValueError:
        emit({"ok": False, "error": "bad JSON"})
        return
    mid = msg.get("id")
    # queued_ms: how long the command waited for the audio loop (diagnostics for slow replies)
    waited = round((time.monotonic() - received) * 1000) if received else 0
    try:
        if msg.get("cmd") == "set":
            rx.apply(msg)
        elif msg.get("cmd") != "status":
            raise ValueError(f"unknown cmd {msg.get('cmd')!r}")
        emit({"id": mid, "ok": True, "state": rx.state(), "queued_ms": waited})
    except Exception as e:  # a bad command must never take the audio down
        emit({"id": mid, "ok": False, "error": str(e), "state": rx.state(), "queued_ms": waited})


def probe():
    import SoapySDR
    from SoapySDR import SOAPY_SDR_RX
    found = SoapySDR.Device.enumerate()
    if not found:
        print("No SDRs found. Is SDRTrunk (or another SDR program) still holding it? Is the USB driver installed?")
        return 1
    for d in found:
        args = dict(d)
        print("device:", ",".join(f"{k}={v}" for k, v in args.items()))
        try:
            dev = SoapySDR.Device(d)  # the Kwargs itself: Debian's binding rejects a plain dict ("make() no match")
            rates = ", ".join(f"{r:g}" for r in dev.listSampleRates(SOAPY_SDR_RX, 0))
            g = dev.getGainRange(SOAPY_SDR_RX, 0)
            print(f"  sample rates: {rates}")
            print(f"  gain range:   {g.minimum():g}..{g.maximum():g} dB")
            del dev
        except Exception as e:
            print(f"  (could not open: {e})")
    return 0


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--probe", action="store_true", help="list SDRs and exit")
    p.add_argument("--device", default="driver=airspy", help="SoapySDR device args (default driver=airspy)")
    p.add_argument("--rate", type=float, default=3e6, help="SDR sample rate in S/s (Airspy Mini: 3e6 or 6e6)")
    p.add_argument("--freq", type=float, default=146.45, help="MHz")
    p.add_argument("--mode", default="fm", choices=MODES)
    p.add_argument("--squelch", type=float, default=-66.0, help="dB; -150 = always open")
    p.add_argument("--gain", type=float, default=15.0, help="dB, SDR overall gain")
    p.add_argument("--deemph-us", type=float, default=530.0, help="FM de-emphasis time constant; 0 = off")
    p.add_argument("--ppm", type=float, default=0.0, help="frequency correction; + if the SDR listens low")
    p.add_argument("--synth", help=argparse.SUPPRESS)  # tests: MODE@MHZ[@DBFS]
    a = p.parse_args(argv)
    if a.probe:
        return probe()

    src = None
    try:
        decimation_plan(a.rate)
        src = SynthSource(a.synth, a.rate, a.gain) if a.synth else SoapySource(a.device, a.rate, a.gain)
        rx = Receiver(src, a.rate, a.freq * 1e6, a.mode, a.squelch, a.gain, a.deemph_us, a.ppm)
    except Exception as e:
        emit({"fatal": f"{type(e).__name__}: {e}"})
        if src:
            src.close()
        return 2

    q = queue.Queue()
    threading.Thread(target=control_reader, args=(q,), daemon=True).start()
    out = sys.stdout.buffer
    emit({"ready": True, "state": rx.state()})
    try:
        while True:
            while not q.empty():
                item = q.get_nowait()
                if item is None:
                    log("control pipe closed; exiting")
                    return 0
                handle(rx, item[1], item[0])
            audio = rx.chan.process(src.read())
            out.write((np.clip(audio, -1, 1) * 32767).astype("<i2").tobytes())
            out.flush()
    except (BrokenPipeError, KeyboardInterrupt):
        return 0
    except Exception as e:
        emit({"fatal": f"{type(e).__name__}: {e}"})
        return 2
    finally:
        src.close()


if __name__ == "__main__":
    sys.exit(main())
