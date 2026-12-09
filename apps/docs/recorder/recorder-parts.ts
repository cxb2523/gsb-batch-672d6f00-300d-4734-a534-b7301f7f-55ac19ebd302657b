import sections from "./sections.json";
import { bakeShape } from "./shapes";
const cap = (width: number, height: number, opening: number, radius: number, barrel = 0) =>
  bakeShape({
    size: [width, height, 16.45],
    corner: 11,
    lip: 1.33,
    dish: { opening, radius, barrel },
  });
const cue = cap(97.25, 92, 27.54, 111.73);
const record = cap(197.5, 181, 72, 399.3);
const paddle = cap(97.25, 181, 30.34, 111.73, 44.25);
export const caps = [
  ...Array.from({ length: 4 }, (_, i) => ({
    shape: cue,
    centre: [67.825 + i * 100.25, -41],
  })),
  { shape: record, centre: [117.95, 98.5] },
  { shape: paddle, centre: [268.325, 98.5] },
  { shape: paddle, centre: [368.575, 98.5] },
];
export const drive = bakeShape({
  size: [408, 408, 34],
  corner: 33,
  section: sections["Drive housing"],
});
export const chassis = bakeShape({
  size: [496, 408, 34],
  corner: 26,
  section: sections["Control housing + signature rail"],
});
