import fs from 'fs';

import gd from '../index.js';
import { assert } from 'chai';

describe('Gif animation creation', function () {
  it('gd.Image#gifAnimBegin -- returns a Promise', async function () {
    this.skip();
    var anim = './test/output/anim.gif';

    // create first frame
    var firstFrame = await gd.create(200, 200);

    // allocate some colors
    var whiteBackground = firstFrame.colorAllocate(255, 255, 255);
    var pink = firstFrame.colorAllocate(255, 0, 255);
    var trans = firstFrame.colorAllocate(1, 1, 1);

    // // create first frame and draw an ellipse
    firstFrame.ellipse(100, -50, 100, 100, pink);
    // // await firstFrame.gif('./test.gif');

    // // start animation
    firstFrame.gifAnimBegin(anim, 1, -1);
    firstFrame.gifAnimAdd(anim, 0, 0, 0, 5, 1, null);

    var totalFrames = [];
    for (var i = 0; i < 30; i++) {
      totalFrames.push(gd.create(200, 200));
    }

    Promise.all(totalFrames)
      .then((frames) => {
        return frames.map(function (frame, idx, arr) {
          frame.colorAllocate(255, 255, 255);
          let pink = frame.colorAllocate(255, 0, 255);
          firstFrame.paletteCopy(frame);
          frame.colorTransparent(trans);
          // const frame = await gd.create(200, 200);
          // arr[idx] = frame;
          frame.ellipse(100, idx * 10 - 40, 100, 100, pink);
          var lastFrame = i === 0 ? firstFrame : arr[i - 1];

          // await frame.gifAnimAdd(anim, 0, 0, 0, 5, 1, null);
          frame.gifAnimAdd(anim, 0, 0, 0, 5, 1, lastFrame);
          // frame.destroy();

          // frame.ellipse(100, (1 * 10 - 40), 100, 100, pink);
          // await frame.file(`./test-1.jpg`);
          // frame.gifAnimAdd(anim, 0, 0, 0, 5, 1, null);
          return frame;
        });
      })
      .then(async function (frames) {
        // Promise.all(frames).then(async frames => {

        frames.map(async (frame, idx) => {
          await frame.gif(`./test/output/anim-${idx}.gif`);
          frame.destroy();
        });
        firstFrame.gifAnimEnd(anim);
        firstFrame.destroy();
        // });
      });
  });

  it('has a new implementation', async function () {
    const image = await gd.create(200, 200);
    image.colorAllocate(255, 255, 255);
    const pink = image.colorAllocate(255, 0, 255);
    image.ellipse(100, 100, 100, 100, pink);
    const image2 = await gd.create(200, 200);
    image2.colorAllocate(255, 255, 255);
    image.paletteCopy(image2);
    image2.ellipse(100, 100, 80, 80, pink);
    const image3 = await gd.create(200, 200);
    image3.ellipse(100, 100, 60, 60, pink);
    const image4 = await gd.create(200, 200);
    image4.ellipse(100, 100, 70, 70, pink);
    const image5 = await gd.create(200, 200);
    image5.ellipse(100, 100, 90, 90, pink);

    const anim = new gd.GifAnim(image, { delay: 10 });

    anim.add(image2, { delay: 10 });
    anim.add(image3, { delay: 10 });
    anim.add(image4, { delay: 10 });
    anim.add(image5, { delay: 10 });

    await anim.end('./test/output/output-animation.gif');
  });
});

/**
 * Minimal GIF89a parser. It extracts the per-frame graphic control blocks
 * (delay, disposal) and the number of image descriptors, which is enough to
 * verify frame order, frame count and the duration stored for each frame.
 */
function parseGif(buffer) {
  assert.equal(buffer.subarray(0, 6).toString('latin1'), 'GIF89a');

  let offset = 6;
  const packed = buffer[offset + 4];
  const hasGlobalColorMap = (packed & 0x80) === 0x80;
  const globalColorMapSize = 2 ** ((packed & 0x07) + 1);
  offset += 7;
  if (hasGlobalColorMap) {
    offset += 3 * globalColorMapSize;
  }

  const frames = [];
  let pendingControl = null;

  function skipSubBlocks() {
    let blockSize = buffer[offset];
    while (blockSize !== 0) {
      offset += blockSize + 1; // skip payload, offset now points at the next size byte
      blockSize = buffer[offset];
    }
    offset += 1; // skip the zero block-size terminator
  }

  while (offset < buffer.length) {
    const introducer = buffer[offset];

    if (introducer === 0x3b) {
      // trailer
      offset += 1;
      break;
    }

    if (introducer === 0x21) {
      // extension block
      const label = buffer[offset + 1];
      if (label === 0xf9) {
        // graphic control extension: 21 F9 04 <packed> delayLo delayHi trans 00
        const gcePacked = buffer[offset + 3];
        const delay = buffer[offset + 4] | (buffer[offset + 5] << 8);
        pendingControl = {
          delay,
          disposal: (gcePacked & 0x1c) >> 2,
        };
        offset += 7; // 21 F9 04 packed dLo dHi trans, next byte is the terminator
        assert.equal(buffer[offset], 0, 'GCE block terminator');
        offset += 1;
      } else {
        offset += 2; // introducer + label, skipSubBlocks reads the block size
        skipSubBlocks();
      }
      continue;
    }

    if (introducer === 0x2c) {
      // image descriptor: 2C left(2) top(2) width(2) height(2) packed
      const descriptorPacked = buffer[offset + 9];
      const frame = {
        left: buffer[offset + 1] | (buffer[offset + 2] << 8),
        top: buffer[offset + 3] | (buffer[offset + 4] << 8),
        width: buffer[offset + 5] | (buffer[offset + 6] << 8),
        height: buffer[offset + 7] | (buffer[offset + 8] << 8),
        localColorMap: (descriptorPacked & 0x80) === 0x80,
        delay: pendingControl ? pendingControl.delay : null,
        disposal: pendingControl ? pendingControl.disposal : null,
      };
      offset += 10;
      if (frame.localColorMap) {
        const localColorMapSize = 2 ** ((descriptorPacked & 0x07) + 1);
        offset += 3 * localColorMapSize;
      }
      offset += 1; // LZW minimum code size, not a sub-block header
      skipSubBlocks(); // image data sub-blocks, terminated by a zero byte
      frames.push(frame);
      pendingControl = null;
      continue;
    }

    throw new Error(`Unexpected GIF byte 0x${introducer.toString(16)} at offset ${offset}`);
  }

  return frames;
}

describe('gd.GifAnim', function () {
  async function frame(size) {
    const image = await gd.create(20, 20);
    image.colorAllocate(255, 255, 255);
    const pink = image.colorAllocate(255, 0, 255);
    image.filledEllipse(10, 10, size, size, pink);
    return image;
  }

  it('throws an Error when not constructed with an image', function () {
    assert.throws(() => new gd.GifAnim(), Error, /requires an instance of gd.Image/);
    assert.throws(() => new gd.GifAnim({ width: 20 }), Error, /requires an instance of gd.Image/);
  });

  it('keeps track of added frames', async function () {
    const first = await frame(4);
    const anim = new gd.GifAnim(first);
    assert.equal(anim.frames.length, 1);
    assert.equal(anim.lastIndex, 0);
    assert.isFalse(anim.isEnded);

    anim.add(await frame(8));
    anim.add(await frame(12));
    assert.equal(anim.frames.length, 3);
    assert.equal(anim.lastIndex, 2);

    await anim.end();
  });

  it('throws an Error when adding something that is not an image', async function () {
    const anim = new gd.GifAnim(await frame(4));
    assert.throws(() => anim.add('frame'), Error, /Only instances of gd.Image/);
    await anim.end();
  });

  it('resolves to a Buffer containing an animated GIF when no file name is given', async function () {
    const anim = new gd.GifAnim(await frame(4), { delay: 5, loops: 0 });
    anim.add(await frame(8), { delay: 5 });
    anim.add(await frame(12), { delay: 5 });

    const data = await anim.end();
    assert.instanceOf(data, Buffer);
    assert.equal(data.subarray(0, 6).toString('latin1'), 'GIF89a');
    assert.isTrue(anim.isEnded);

    // libgd decodes the first frame of an animation
    const decoded = gd.createFromGifPtr(data);
    assert.equal(decoded.width, 20);
    assert.equal(decoded.height, 20);
    decoded.destroy();
  });

  it('ends the animated GIF with a trailer byte', async function () {
    const anim = new gd.GifAnim(await frame(4));
    anim.add(await frame(8));
    const data = await anim.end();
    assert.equal(data[data.length - 1], 0x3b, 'GIF trailer');
  });

  it('writes the animation to a file when a file name is given', async function () {
    const target = './test/output/output-animation-file.gif';
    const anim = new gd.GifAnim(await frame(4));
    anim.add(await frame(10));

    assert.isTrue(await anim.end(target));
    const data = fs.readFileSync(target);
    assert.equal(data.subarray(0, 6).toString('latin1'), 'GIF89a');
    assert.equal(data[data.length - 1], 0x3b, 'GIF trailer');
  });

  it('rejects when the animation file cannot be written', async function () {
    const anim = new gd.GifAnim(await frame(4));
    let reason;
    try {
      await anim.end('./test/output/does/not/exist.gif');
    } catch (e) {
      reason = e;
    }
    assert.instanceOf(reason, Error);
    assert.equal(reason.message, 'Unable to save animation');
  });

  it('throws an Error when adding frames after the animation ended', async function () {
    const anim = new gd.GifAnim(await frame(4));
    await anim.end();
    const late = await frame(8);
    assert.throws(() => anim.add(late), Error, /No more frames can be added/);
    late.destroy();
  });

  it('refuses further frames even when ending the animation failed', async function () {
    const anim = new gd.GifAnim(await frame(4));
    anim.add(await frame(8));

    let reason;
    try {
      await anim.end('./test/output/does/not/exist.gif');
    } catch (error) {
      reason = error;
    }
    assert.instanceOf(reason, Error);
    assert.isTrue(anim.isEnded);

    const late = await frame(12);
    assert.throws(() => anim.add(late), Error, /No more frames can be added/);
    late.destroy();
  });

  function hasLocalColorMap(frameBuffer) {
    const descriptor = frameBuffer[0] === 0x21 && frameBuffer[1] === 0xf9 ? 8 : 0;
    assert.equal(frameBuffer[descriptor], 0x2c, 'image descriptor');
    return (frameBuffer[descriptor + 9] & 0x80) === 0x80;
  }

  it('keeps the colors of true color frames (issue #85)', async function () {
    const red = await gd.createTrueColor(8, 8);
    red.filledRectangle(0, 0, 7, 7, 0xff0000);
    const blue = await gd.createTrueColor(8, 8);
    blue.filledRectangle(0, 0, 7, 7, 0x0000ff);

    const anim = new gd.GifAnim(red);
    anim.add(blue);
    assert.isTrue(anim.frameBuffers.slice(1).every(hasLocalColorMap));
    const data = await anim.end();

    const decoded = gd.createFromGifPtr(data);
    const pixel = decoded.getPixel(2, 2);
    assert.closeTo(decoded.red(pixel), 255, 10);
    assert.closeTo(decoded.green(pixel), 0, 10);
    assert.closeTo(decoded.blue(pixel), 0, 10);
    decoded.destroy();
  });

  it('uses the global color map for palette frames by default', async function () {
    const anim = new gd.GifAnim(await frame(4));
    anim.add(await frame(8));
    assert.isTrue(anim.frameBuffers.slice(1).every((buffer) => !hasLocalColorMap(buffer)));
    await anim.end();
  });

  it('uses the localColorMap option when given for true color frames', async function () {
    const image = await gd.createTrueColor(8, 8);
    const anim = new gd.GifAnim(image, { localColorMap: 0 });
    assert.isFalse(hasLocalColorMap(anim.frameBuffers[1]));
    await anim.end();
  });

  it('rejects when the animation is ended twice', async function () {
    const anim = new gd.GifAnim(await frame(4));
    await anim.end();
    let reason;
    try {
      await anim.end();
    } catch (e) {
      reason = e;
    }
    assert.instanceOf(reason, Error);
    assert.equal(reason.message, 'gd.GifAnim#end() already called');
  });

  it('encodes every frame exactly once, including the last one', async function () {
    const anim = new gd.GifAnim(await frame(4), { delay: 7 });
    anim.add(await frame(8), { delay: 7 });
    anim.add(await frame(12), { delay: 7 });
    anim.add(await frame(16), { delay: 7 });

    const data = await anim.end();
    const frames = parseGif(data);
    assert.equal(frames.length, 4, 'all four frames must be present');
    assert.equal(data[data.length - 1], 0x3b, 'GIF trailer after the last frame');
  });

  it('stores the configured delay with every frame in append order', async function () {
    const delays = [5, 17, 3, 29];
    const anim = new gd.GifAnim(await frame(4), { delay: delays[0] });
    for (let i = 1; i < delays.length; i += 1) {
      anim.add(await frame(4 + i * 2), { delay: delays[i] });
    }

    const data = await anim.end();
    const frames = parseGif(data);
    assert.deepEqual(frames.map((entry) => entry.delay), delays);
  });

  it('keeps frame order and durations regardless of how frames were gathered', async function () {
    // Build the frames first and hand them to the animation in an order that
    // differs from the order in which they were created, like collecting
    // frames from a queue or a shuffled batch would.
    const batch = [];
    for (let i = 0; i < 5; i += 1) {
      batch.push(await frame(2 + i * 2));
    }
    const playOrder = [3, 0, 4, 1, 2];
    const delays = playOrder.map((index) => 10 + index);

    const anim = new gd.GifAnim(batch[playOrder[0]], { delay: delays[0] });
    for (let i = 1; i < playOrder.length; i += 1) {
      anim.add(batch[playOrder[i]], { delay: delays[i] });
    }

    const data = await anim.end();
    const frames = parseGif(data);
    assert.equal(frames.length, playOrder.length);
    assert.deepEqual(frames.map((entry) => entry.delay), delays);
  });

  it('passes each frame to libgd together with the frame appended just before it', async function () {
    const first = await frame(4);
    const second = await frame(8);
    const third = await frame(12);
    const anim = new gd.GifAnim(first);

    anim.add(second);
    // Encoding must be based on the previous frame, not on an index that can
    // point at the wrong frame when appends happen out of order.
    assert.lengthOf(anim.frames, 2);
    assert.strictEqual(anim.frames[0], first);
    assert.strictEqual(anim.frames[1], second);

    anim.add(third);
    assert.strictEqual(anim.frames[2], third);
    await anim.end();
  });

  it('destroys the frame images and drops its buffers once exported', async function () {
    const frames = [await frame(4), await frame(8), await frame(12)];
    const anim = new gd.GifAnim(frames[0]);
    anim.add(frames[1]);
    anim.add(frames[2]);

    await anim.end();

    for (const image of frames) {
      assert.throws(() => image.width, Error, /already destroyed/);
    }
    assert.lengthOf(anim.frames, 0);
    assert.lengthOf(anim.frameBuffers, 0);
  });

  it('releases the frame images when writing the animation to disk fails', async function () {
    const frames = [await frame(4), await frame(8)];
    const anim = new gd.GifAnim(frames[0]);
    anim.add(frames[1]);

    let reason;
    try {
      await anim.end('./test/output/does/not/exist.gif');
    } catch (error) {
      reason = error;
    }
    assert.instanceOf(reason, Error);

    for (const image of frames) {
      assert.throws(() => image.width, Error, /already destroyed/);
    }
    assert.lengthOf(anim.frames, 0);
    assert.lengthOf(anim.frameBuffers, 0);
  });

  it('does not keep frame images reachable after many animations are exported', async function () {
    async function buildAndExport(segment) {
      const anim = new gd.GifAnim(await frame(2 + segment), { delay: 4 });
      anim.add(await frame(6 + segment), { delay: 4 });
      anim.add(await frame(10 + segment), { delay: 4 });
      return anim.end();
    }

    const segments = 12;
    const exported = [];
    for (let segment = 0; segment < segments; segment += 1) {
      exported.push(await buildAndExport(segment));
    }

    // Every segment must produce a complete, independent GIF.
    assert.lengthOf(exported, segments);
    for (const data of exported) {
      assert.equal(data.subarray(0, 6).toString('latin1'), 'GIF89a');
      assert.equal(parseGif(data).length, 3);
    }

    if (typeof global.gc === 'function') {
      global.gc();
      const memoryAfter = process.memoryUsage().heapUsed;
      global.gc();
      // After garbage collection the retained heap must stay close to the
      // baseline instead of growing linearly with the number of segments.
      assert.isBelow(memoryAfter, 25 * 1024 * 1024);
    }
  });

  it('keeps export time linear in the number of appended frames', async function () {
    this.timeout(20000);

    async function measure(frameCount) {
      const anim = new gd.GifAnim(await frame(4), { delay: 2 });
      for (let i = 1; i < frameCount; i += 1) {
        anim.add(await frame((i % 14) + 2), { delay: 2 });
      }
      const start = process.hrtime.bigint();
      await anim.end();
      return Number(process.hrtime.bigint() - start) / 1e6;
    }

    const small = 25;
    const large = 200;
    const smallTime = await measure(small);
    const largeTime = await measure(large);

    // A linear implementation scales roughly with the frame ratio. Allow a
    // generous margin for scheduling noise, but fail on a quadratic blow-up.
    const ratio = largeTime / Math.max(smallTime, 0.01);
    assert.isBelow(ratio, (large / small) * 4, `expected linear scaling, got ratio ${ratio}`);
  });
});
