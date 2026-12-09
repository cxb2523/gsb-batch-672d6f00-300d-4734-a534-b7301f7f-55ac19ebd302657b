import { expect, test } from 'vitest';
import { formatRate, globToRegExp, formatTable } from './format.ts';
import type { BenchmarkDefinition, BenchmarkResult } from 'webgpu-bench-core';

test('globToRegExp', () => {
  expect(globToRegExp('f16-*').test('f16-vec4')).toBe(true);
  expect(globToRegExp('f16-*').test('f32-vec4')).toBe(false);
  expect(globToRegExp('read-*').test('read-linear')).toBe(true);
  expect(globToRegExp('f?2-div').test('f32-div')).toBe(true);
  expect(globToRegExp('read.linear').test('readxlinear')).toBe(false);
});

test('formatRate', () => {
  expect(formatRate(1.544e12, 'FLOP')).toBe('1.54 TFLOP/s');
  expect(formatRate(82_040_000_000, 'B')).toBe('82.04 GB/s');
  expect(formatRate(12, 'OP')).toBe('12.00 OP/s');
});

const defs = [
  { id: 'texture-interp-builtin', metric: { key: 'bytes', unit: 'B', name: 'Bandwidth' } },
  { id: 'texture-interp-manual', metric: { key: 'bytes', unit: 'B', name: 'Bandwidth' } },
] as unknown as BenchmarkDefinition[];

function row(overrides: Partial<BenchmarkResult>): BenchmarkResult {
  return {
    id: 'texture-interp-builtin',
    category: 'bandwidth',
    status: 'ok',
    rows: 1,
    cols: 1,
    innerIterations: 1,
    timesMs: [],
    throttledMs: [],
    timingMethod: 'gpu-timestamp',
    ...overrides,
  };
}

test('formatTable shows the rate for an ok row and no degradation marker on the full-capability path', () => {
  const line = formatTable([row({ metricValue: 1024 })], defs).split('\n')[0]!;
  expect(line).toContain('texture-interp-builtin');
  expect(line).toContain('1.02 kB/s');
  expect(line).not.toContain('degraded');
});

test('formatTable keeps the rate but annotates an ok row measured through a degraded path', () => {
  const line = formatTable(
    [
      row({
        metricValue: 1024,
        degraded: {
          code: 'float32-filter-emulated',
          message: 'Device lacks float32-filterable.',
        },
      }),
    ],
    defs,
  ).split('\n')[0]!;
  expect(line).toContain('1.02 kB/s');
  expect(line).toContain('degraded: float32-filter-emulated');
});

test('formatTable reports skipped rows separately from degraded ok rows', () => {
  const lines = formatTable(
    [
      row({
        id: 'texture-interp-manual',
        status: 'skipped',
        metricValue: undefined,
        message: 'missing feature',
      }),
    ],
    defs,
  );
  expect(lines).toContain('skipped: missing feature');
  expect(lines).not.toContain('degraded');
});
