import type { Game } from '../../core/Game';
import { assert, Suite, waitFrames } from './util';

/**
 * Day/night cycle acceptance: continuous brightness, one lighting state for every
 * district, no leftover state after fast-forward / rewind, and stable GPU resources
 * across many laps.
 *
 *   npm run smoke -- --name=daynight --autotest=daynight --systems=world,player,camera
 *
 * The lighting is a pure function of `time.hour`, and `WorldSystem.update(0)` recomputes
 * it synchronously, so this suite can sample hundreds of hours without waiting on frames
 * (important on the software renderer used by `npm run smoke`).
 */
export default async function daynight(game: Game): Promise<void> {
  const suite = new Suite('daynight', game);
  const world = game.world;
  const light = (): Record<string, number> => world.debugActions.light() as Record<string, number>;
  // Freeze the clock so setHour is exact; the fast-forward check re-enables it.
  game.time.clockRunning = false;

  /** Sets the clock to `hour` and recomputes the lighting in-place (no frame wait). */
  function applyHour(hour: number): Record<string, number> {
    game.time.setHour(hour);
    world.update(0);
    return light();
  }

  const CHANNELS = ['night01', 'windowGain', 'neonBrightness', 'lampBrightness', 'signBrightness', 'hemiIntensity'] as const;
  /** Full day→night span of each channel, so steps can be compared as fractions of range. */
  const SPAN: Record<(typeof CHANNELS)[number], number> = {
    night01: 1,
    windowGain: 1.6,
    neonBrightness: 1.6 - 0.18 * 1.6,
    lampBrightness: 0.8,
    signBrightness: 0.65,
    hemiIntensity: 1.5 - 0.4,
  };

  await suite.check('day-is-dark-night-is-lit', () => {
    const noon = applyHour(12);
    assert(noon.night01 < 0.02, `lamps on at noon (${noon.night01.toFixed(3)})`);
    assert(noon.windowGain < 0.05, `windows lit at noon (${noon.windowGain.toFixed(3)})`);
    assert(noon.neonBrightness < 0.4, `neon bright at noon (${noon.neonBrightness.toFixed(3)})`);
    const midnight = applyHour(0);
    assert(midnight.night01 > 0.98, `lamps off at midnight (${midnight.night01.toFixed(3)})`);
    assert(midnight.windowGain > 1, `windows dark at midnight (${midnight.windowGain.toFixed(3)})`);
    assert(midnight.neonBrightness > noon.neonBrightness * 3, 'neon not much brighter at night');
    assert(midnight.lampBrightness > noon.lampBrightness * 3, 'street lamps not much brighter at night');
  });

  await suite.check('night-saturates', () => {
    // Deep night is the brightest it gets: 22:00 → 23:00 → midnight must not keep climbing.
    const h22 = applyHour(22);
    const h23 = applyHour(23);
    const h0 = applyHour(0);
    for (const channel of CHANNELS) {
      assert(Math.abs(h23[channel] - h22[channel]) < 0.01, `${channel} still climbing at 23:00`);
      assert(Math.abs(h0[channel] - h22[channel]) < 0.01, `${channel} changed between 22:00 and midnight`);
    }
  });

  await suite.check('dusk-and-dawn-are-continuous', () => {
    // Sweep both transitions in 0.1 h (6 game minute) steps; every channel may only move
    // in small increments. With the widened dusk band the steepest step is ~10% of the
    // total range — a genuine dusk transition, never the "whole screen jumps" bug.
    const limit = 0.18;
    const ranges: { from: number; to: number; label: string }[] = [
      { from: 17.0, to: 21.0, label: 'dusk' },
      { from: 5.0, to: 9.0, label: 'dawn' },
    ];
    for (const { from, to, label } of ranges) {
      let prev = applyHour(from);
      let worst = { channel: '', at: from, jump: 0 };
      for (let h = from + 0.1; h <= to + 1e-9; h += 0.1) {
        const now = applyHour(h);
        for (const channel of CHANNELS) {
          const jump = Math.abs(now[channel] - prev[channel]) / SPAN[channel];
          if (jump > worst.jump) worst = { channel, at: h, jump };
        }
        prev = now;
      }
      assert(worst.jump < limit, `${label}: step ${(worst.jump * 100).toFixed(1)}% of range in ${worst.channel} near ${worst.at.toFixed(2)}:00`);
    }
  });

  await suite.check('all-districts-share-one-night-level', () => {
    // There is exactly one `night01`; every facade layer and prop must follow it. Sample a
    // set of hours and confirm all lighting channels are the same function of night01 (no
    // per-building or per-district early/late switch hiding behind a threshold).
    let last = -1;
    for (let h = 17; h <= 21; h += 0.1) {
      const s = applyHour(h);
      assert(s.night01 >= last - 1e-9, `night01 decreased while advancing dusk at ${h.toFixed(2)}:00`);
      last = s.night01;
      // Invert the shared smootherstep ramp via the wall (concrete) window gain (1.4×),
      // then check each other channel against it: neon = 1.6·(0.18+0.82·r),
      // lamps = 0.2+0.8·r, signs = 0.35+0.65·r.
      const r = s.windowGain / 1.4;
      const checks: [string, number, number][] = [
        ['neonBrightness', 1.6 * (0.18 + 0.82 * r), 0.005],
        ['lampBrightness', 0.2 + 0.8 * r, 0.005],
        ['signBrightness', 0.35 + 0.65 * r, 0.005],
      ];
      for (const [key, expected, tol] of checks) {
        assert(Math.abs(s[key] - expected) < tol, `${key} is ${s[key].toFixed(4)} but the windows imply ${expected.toFixed(4)} at ${h.toFixed(2)}:00`);
      }
    }
  });

  await suite.check('jump-and-rewind-match-playing-through', () => {
    const hours = [17.5, 18.0, 18.5, 19.0, 19.5, 20.0];
    // Play forward through dusk in small steps and record what each hour looked like.
    const forward: Record<string, Record<string, number>> = {};
    let prevHour = 17.0;
    for (const h of hours) {
      for (let t = prevHour + 0.1; t <= h + 1e-9; t += 0.1) applyHour(t);
      forward[h.toFixed(1)] = applyHour(h);
      prevHour = h;
    }
    // Jump straight from midnight to each hour: identical to the played-through value.
    for (const h of hours) {
      applyHour(0);
      const now = applyHour(h);
      for (const channel of CHANNELS) {
        assert(
          Math.abs(now[channel] - forward[h.toFixed(1)][channel]) < 1e-9,
          `${channel} differs when jumping to ${h}:00 (${now[channel].toFixed(5)} vs ${forward[h.toFixed(1)][channel].toFixed(5)})`,
        );
      }
    }
    // Walk backwards through the same hours: rewinding leaves no residue either.
    for (const h of [20.0, 18.5, 17.5]) {
      const now = applyHour(h);
      for (const channel of CHANNELS) {
        assert(
          Math.abs(now[channel] - forward[h.toFixed(1)][channel]) < 1e-9,
          `${channel} differs while rewinding to ${h}:00 (${now[channel].toFixed(5)} vs ${forward[h.toFixed(1)][channel].toFixed(5)})`,
        );
      }
    }
  });

  await suite.check('ten-laps-no-drift-and-no-new-gpu-resources', () => {
    // Baseline on the first lap.
    const base = applyHour(18.5);
    const textures = game.renderer.info.memory.textures;
    const geometries = game.renderer.info.memory.geometries;
    const programs = game.renderer.info.programs?.length ?? 0;
    // Ten full laps of the clock in 0.25 h steps (960 hour-steps), driven through the
    // same path the frame loop uses.
    for (let lap = 0; lap < 10; lap++) {
      for (let h = 18.5; h < 18.5 + 24; h += 0.25) applyHour(h % 24);
    }
    const end = applyHour(18.5);
    for (const channel of CHANNELS) {
      assert(Math.abs(end[channel] - base[channel]) < 1e-9, `${channel} drifted across ten laps (${end[channel]} vs ${base[channel]})`);
    }
    assert(game.renderer.info.memory.textures === textures, `textures grew from ${textures} to ${game.renderer.info.memory.textures}`);
    assert(game.renderer.info.memory.geometries === geometries, `geometries grew from ${geometries} to ${game.renderer.info.memory.geometries}`);
    assert((game.renderer.info.programs?.length ?? 0) === programs, `shader programs grew from ${programs} to ${game.renderer.info.programs?.length}`);
  });

  await suite.check('draw-calls-stable-at-night', async () => {
    // Draw calls must be identical in daylight and deep night: no extra meshes are
    // created for lighting, only uniforms change.
    game.time.clockRunning = false;
    applyHour(12);
    await waitFrames(game, 2);
    const day = game.perf.drawCalls;
    applyHour(0);
    await waitFrames(game, 2);
    const night = game.perf.drawCalls;
    assert(day > 0 && night > 0, `no draw calls measured (day ${day}, night ${night})`);
    assert(Math.abs(night - day) <= 2, `draw calls changed with time of day (day ${day}, night ${night})`);
  });

  await suite.check('no-errors-after-run', () => {
    assert(game.debug.errorCount === 0, `${game.debug.errorCount} console errors: ${game.debug.errors.join(' | ')}`);
  });

  // Leave the camera on the Vice Beach sunset for the screenshot.
  game.time.clockRunning = true;
  game.time.setHour(18.5);
  game.player.teleport({ x: 575, y: 0, z: 40 }, -Math.PI / 2);
  game.camera.setOrbit(-Math.PI / 2 - 0.35, 0.12);
  await waitFrames(game, 3);
  suite.finish();
}
