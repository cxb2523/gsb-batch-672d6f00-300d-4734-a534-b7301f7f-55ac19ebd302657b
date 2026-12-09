// Mono PCM goes through the same transport and scratch head as a microphone take.
const rate = 24000;
const tau = 2 * Math.PI;
const duration = 16;
const ambienceFloor = 0.025;

function noiseSource(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

function event(out: Float32Array, start: number, length: number, voice: (time: number) => number) {
  let j = Math.floor(start * rate) % out.length;
  for (let i = 0; i < length * rate; i++) {
    out[j] += voice(i / rate);
    if (++j === out.length) j = 0;
  }
}

function air(out: Float32Array, rng: () => number, ocean: boolean) {
  let low = 0,
    mid = 0,
    mist = 0;
  // Warm the filters before the downbeat and fold the extra tail into the loop.
  const overlap = rate / 8;
  for (let i = -overlap; i < out.length + overlap; i++) {
    const t = i / out.length;
    const white = rng() * 2 - 1;
    const swell =
      0.5 + 0.5 * Math.sin(tau * (2 * t + 0.11 * Math.sin(tau * t) - 0.17));
    low += 0.023 * (white - low);
    mid += (0.09 + (ocean ? 0.19 * swell : 0.08)) * (white - mid);
    mist += 0.52 * (white - mist);
    const sample = ocean
      ? (0.11 * ambienceFloor + 0.86 * swell ** 3) *
        (1.7 * low + 0.36 * mid + 0.09 * swell * (mist - mid))
      : ambienceFloor *
        (0.8 + 0.12 * Math.cos(tau * t)) *
        (0.2 * mid + 0.09 * (mist - mid));
    if (i >= 0) {
      if (i < overlap)
        out[i] = sample * Math.sin(((i / overlap) * Math.PI) / 2);
      else if (i < out.length) out[i] = sample;
      else
        out[i - out.length] +=
          sample * Math.cos((((i - out.length) / overlap) * Math.PI) / 2);
    }
  }
}

function rain(out: Float32Array, rng: () => number) {
  air(out, rng, false);
  for (
    let at = 0.04;
    at < duration;
    at += 0.022 - 0.077 * Math.log(1 - rng())
  ) {
    const hz = 560 + 1240 * rng(),
      decay = 0.012 + 0.027 * rng();
    const level = 0.025 + 0.2 * rng() ** 3;
    event(
      out,
      at,
      decay * 8,
      (t) =>
        level *
        (1 - Math.exp(-t / 0.0025)) *
        Math.exp(-t / decay) *
        (0.78 * Math.sin(tau * hz * (t + 0.0018 * Math.exp(-t / 0.009))) +
          0.08 * (rng() * 2 - 1)),
    );
  }
}

function piano(out: Float32Array) {
  // Two open voicings; the upper notes arrive after the bass has begun to decay.
  const score = [
    [0.12, 48, 0.64],
    [0.25, 55, 0.48],
    [0.47, 62, 0.37],
    [1.75, 64, 0.6],
    [3.42, 67, 0.47],
    [5.38, 62, 0.37],
    [7.94, 41, 0.65],
    [8.12, 53, 0.4],
    [8.34, 60, 0.45],
    [9.7, 64, 0.46],
    [11.42, 62, 0.41],
    [13.27, 57, 0.32],
  ];
  for (const [at, midi, strength] of score) {
    const hz = 440 * 2 ** ((midi - 69) / 12);
    for (const [ratio, amp, decay] of [
      [1, 0.75, 1.28],
      [1.0014, 0.25, 1.45],
      [2.002, 0.31, 0.82],
      [3.007, 0.12, 0.53],
      [4.016, 0.036, 0.3],
    ]) {
      const step = (tau * hz * ratio) / rate,
        r = Math.exp(-1 / (rate * decay));
      const c = 2 * r * Math.cos(step),
        r2 = r * r;
      let prev = 0,
        now = Math.sin(step) * strength * amp;
      event(out, at, 6 * decay, (t) => {
        const sample = now;
        now = c * sample - r2 * prev;
        prev = sample;
        return (
          sample * Math.min(1, t / 0.015) * Math.min(1, (6 * decay - t) / 0.12)
        );
      });
    }
  }
}

function grove(out: Float32Array, rng: () => number) {
  air(out, rng, false);
  for (let i = 0; i < out.length; i++)
    out[i] *= 0.55 + 0.36 * Math.sin((tau * i) / out.length) ** 2;
  // Each perch has its own phrase and rests; their clocks drift across one another.
  const flock = [
    {
      hz: 2450,
      notes: [1, 1.13],
      slope: 0.21,
      arch: 0.12,
      trill: 0,
      overtone: 0.12,
      length: 0.087,
      gap: 0.068,
      rest: 0.64,
      gain: 0.083,
    },
    {
      hz: 3030,
      notes: [1.06, 1, 0.92],
      slope: -0.18,
      arch: 0.09,
      trill: 0,
      overtone: 0.05,
      length: 0.07,
      gap: 0.047,
      rest: 1.08,
      gain: 0.05,
    },
    {
      hz: 1950,
      notes: [0.94, 1.12, 1.06],
      slope: 0.04,
      arch: 0.24,
      trill: 14,
      overtone: 0.15,
      length: 0.117,
      gap: 0.083,
      rest: 0.91,
      gain: 0.073,
    },
    {
      hz: 3480,
      notes: [1, 1.03, 1, 0.98],
      slope: -0.08,
      arch: 0.06,
      trill: 27,
      overtone: 0.03,
      length: 0.05,
      gap: 0.031,
      rest: 1.35,
      gain: 0.034,
    },
  ];
  for (const [index, bird] of flock.entries()) {
    let at = 0.06 + 0.19 * index;
    while (at < duration) {
      const pitch = bird.hz * (0.93 + 0.14 * rng());
      const pace = 0.82 + 0.38 * rng();
      const level = bird.gain * (0.76 + 0.26 * rng());
      for (const note of bird.notes) {
        if (at >= duration) break;
        const length = bird.length * pace * (0.82 + 0.38 * rng());
        let phase = 0;
        event(out, at, length, (t) => {
          const u = t / length;
          const ripple = Math.sin(tau * bird.trill * t);
          const hz =
            pitch *
            note *
            (1 +
              bird.slope * (u - 0.5) +
              bird.arch * Math.sin(Math.PI * u) +
              0.015 * ripple);
          phase += (tau * hz) / rate;
          return (
            level *
            Math.sin(Math.PI * u) ** 2 *
            (1 - 0.12 * ripple) *
            (Math.sin(phase) + bird.overtone * Math.sin(2 * phase))
          );
        });
        at += length + bird.gap * pace * (0.75 + 0.5 * rng());
      }
      at += bird.rest * (0.58 + 0.86 * rng());
    }
  }
}

export function factoryTake(slot: number) {
  const samples = new Float32Array(rate * duration);
  const rng = noiseSource(0x5a17 + slot);
  switch (slot) {
    case 1:
      rain(samples, rng);
      break;
    case 2:
      air(samples, rng, true);
      break;
    case 3:
      piano(samples);
      break;
    case 4:
      grove(samples, rng);
      break;
    default:
      throw new RangeError("Unknown recorder slot");
  }
  // Fixed trims preserve the foreground level when an ambience bed is turned down.
  const gain = [1.42, 0.684, 0.2823799202177269, 1.838][slot - 1];
  for (let i = 0; i < samples.length; i++) samples[i] *= gain;
  return { samples, rate };
}
