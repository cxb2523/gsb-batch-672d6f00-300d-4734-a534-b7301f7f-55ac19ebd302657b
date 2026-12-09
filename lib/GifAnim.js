/**
 * Wrapper class around GD's Gif animation functions
 * Copyright (c) 2020 Vincent Bruijn <vebruijn@gmail.com>
 *
 * MIT Licensed
 */

import bindings from './bindings.js';
import fs from 'fs';

export default class GifAnim {
  constructor(image, options = {}) {
    if (!image || image.constructor !== bindings.Image) {
      throw new Error(
        'Constructor requires an instance of gd.Image as first parameter'
      );
    }
    options = Object.assign(
      {
        globalColorMap: 1,
        loops: -1,
        localColorMap: image.trueColor ? 1 : 0,
        leftOffset: 0,
        topOffset: 0,
        delay: 100,
        disposal: 1,
      },
      options
    );
    this.isEnded = false;
    // Frames are stored in the exact order in which they are added, so the
    // animation always plays back in that order no matter how the caller
    // gathered the frames. The same ordered list drives frame encoding,
    // keeping each add() an O(1) operation and the whole export linear.
    this.frames = [];

    const animationMetaData = image.gifAnimBegin(
      options.globalColorMap,
      options.loops
    );
    this.frameBuffers = [animationMetaData];

    const firstFrame = image.gifAnimAdd(
      options.localColorMap,
      options.leftOffset,
      options.topOffset,
      options.delay,
      options.disposal,
      null
    );

    // keep reference to images because
    // they are used by gd.Image.prototype.gifAnimAdd()
    this.frameBuffers.push(firstFrame);
    this.frames.push(image);
  }

  /**
   * Add a new frame to the animation
   * @param {gd.Image} image Image to add as next frame
   * @param {object} options Object containing meta data for the frame
   */
  add(image, options = {}) {
    if (!image || image.constructor !== bindings.Image) {
      throw new Error(
        'Only instances of gd.Image can be added as additional frames.'
      );
    }

    if (this.isEnded) {
      throw new Error(
        'No more frames can be added to this animation, gd.GifAnim#end() has been called earlier for this instance.'
      );
    }

    options = Object.assign(
      {
        localColorMap: image.trueColor ? 1 : 0,
        leftOffset: 0,
        topOffset: 0,
        delay: 100,
        disposal: 1,
      },
      options
    );

    // The frame is appended at the end on purpose: gifAnimAdd needs the
    // frame added just before this one, and appending guarantees that both
    // the encoded buffers and the frame images stay in playback order.
    const previousImage = this.frames[this.frames.length - 1];

    const newFrame = image.gifAnimAdd(
      options.localColorMap,
      options.leftOffset,
      options.topOffset,
      options.delay,
      options.disposal,
      previousImage
    );

    this.frameBuffers.push(newFrame);
    this.frames.push(image);
  }

  get lastIndex() {
    return this.frames.length - 1;
  }

  /**
   * Free every frame image still held by this animation and drop all
   * references to frames and encoded buffers. After this call the JS
   * objects and, once garbage collected, the underlying gd images no
   * longer occupy memory. Safe to call more than once.
   */
  releaseFrames() {
    const frames = this.frames;
    this.frames = [];
    this.frameBuffers = [];

    for (const image of frames) {
      // gd.Image#destroy() is idempotent on the native side, so a frame
      // that was already destroyed by the caller does not cause an error.
      if (image && typeof image.destroy === 'function') {
        image.destroy();
      }
    }
  }

  end(outName) {
    return new Promise((resolve, reject) => {
      if (this.isEnded) {
        return reject(new Error('gd.GifAnim#end() already called'));
      }

      // Mark the animation as ended before touching the disk so that no
      // further frames can be added even if the write fails.
      let trailer;
      try {
        trailer = this.frames[this.lastIndex].gifAnimEnd();
      } catch (error) {
        this.isEnded = true;
        this.releaseFrames();
        return reject(error);
      }
      this.frameBuffers.push(trailer);
      this.isEnded = true;

      const output = Buffer.concat(this.frameBuffers);

      const finish = (error) => {
        // Whether or not the data reached the disk, the animation is
        // finished: release the frame images and the encoded buffers so a
        // failed write cannot leak the memory they occupy.
        this.releaseFrames();

        if (error) {
          return reject(new Error('Unable to save animation', { cause: error }));
        }

        if (typeof outName === 'string' && outName.length) {
          return resolve(true);
        }
        resolve(output);
      };

      if (typeof outName === 'string' && outName.length) {
        fs.writeFile(outName, output, (error) => finish(error));
      } else {
        finish(null);
      }
    });
  }
}
