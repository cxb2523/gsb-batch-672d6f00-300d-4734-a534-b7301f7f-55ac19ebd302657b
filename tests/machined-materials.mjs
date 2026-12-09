import assert from "node:assert/strict";
import { machined, filament, keybed } from "@oyn/materials";
const metal = machined.create({ relief: 0.05 });
assert.deepEqual(metal.measurePadding(80, 160), metal.measurePadding(160, 80));
assert.ok(metal.measurePadding(320, 640).x > metal.measurePadding(80, 160).x);
const glass = machined.create({ finish: "glass", color: "#12191d" });
assert.equal(glass.parameters.get(5), 3);
const state = metal.parameters.snapshot();
for (const props of [
  { color: "none" },
  { relief: Infinity },
  { finish: "invalid" },
]) {
  assert.throws(() => metal.update(props));
  assert.deepEqual(metal.parameters.snapshot(), state);
}
assert.equal(metal.update({ relief: -0.2 }), "layout");
assert.equal(metal.measurePadding(160, 80).x, 1);
const points = Array.from({ length: 7 }, (_, i) => [i / 6, 0.5]);
const wire = filament.create({ points, radius: 0.1 });
const before = wire.parameters.snapshot();
for (const props of [
  { points: [], radius: 0.2 },
  { points, radius: NaN },
  { points: [...points.slice(1), [0, Infinity]], radius: 0.1 },
]) {
  assert.throws(() => wire.update(props));
  assert.deepEqual(wire.parameters.snapshot(), before);
}
assert.equal(wire.update({ points, radius: 0.2 }), "layout");
console.log(
  "PASS: relative relief and filament radius, atomic updates and padding.",
);

const block = { x: 0, y: 0, width: 40, height: 60, radius: 5, rise: 3 };
const receiver = keybed.create({ blocks: [block] });
const bedState = receiver.parameters.snapshot();
for (const blocks of [
  [{ ...block, rise: -1 }],
  Array(33).fill(block),
  [{ ...block, width: NaN }],
]) {
  assert.throws(() => receiver.update({ blocks }));
  assert.deepEqual(receiver.parameters.snapshot(), bedState);
}
const face = machined.create({ relief: 0.1, castShadow: false });
assert.equal(face.measurePadding(100, 100).x, 1);

const barrel = machined.create({ section: "barrel" });
assert.equal(barrel.parameters.get(7), 1);
assert.throws(() => barrel.update({ section: "unknown" }));
barrel.update({});
assert.equal(barrel.parameters.get(7), 0);
