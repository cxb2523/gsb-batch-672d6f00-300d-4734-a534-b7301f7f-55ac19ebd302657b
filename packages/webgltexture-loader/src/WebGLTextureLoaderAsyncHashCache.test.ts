import WebGLTextureLoaderAsyncHashCache from "./WebGLTextureLoaderAsyncHashCache.js";

const mockGL = (deleted: WebGLTexture[] = []) =>
  ({
    deleteTexture: (t: WebGLTexture) => {
      deleted.push(t);
    },
  }) as unknown as WebGLRenderingContext;

class FakeLoader extends WebGLTextureLoaderAsyncHashCache<number> {
  loadNoCacheCalls = 0;
  override canLoad(input: unknown) {
    return typeof input === "number";
  }
  override inputHash(input: number) {
    return input;
  }
  override loadNoCache(input: number) {
    this.loadNoCacheCalls++;
    return {
      promise: Promise.resolve({
        texture: { id: input } as unknown as WebGLTexture,
        width: 2,
        height: 2,
      }),
      dispose: () => {},
    };
  }
}

test("load resolves and get returns the same value afterwards", async () => {
  const loader = new FakeLoader(mockGL());
  const res = await loader.load(42);
  expect(res).toMatchObject({ width: 2, height: 2 });
  expect(loader.get(42)).toBe(res);
  expect(loader.get(43)).toBeUndefined();
  loader.dispose();
});

test("load is idempotent: same input returns the exact same Promise", () => {
  const loader = new FakeLoader(mockGL());
  const p1 = loader.load(42);
  const p2 = loader.load(42);
  expect(p1).toBe(p2);
  expect(loader.loadNoCacheCalls).toBe(1);
  loader.dispose();
});

test("cancelLoad invokes the underlying dispose and clears the promise", () => {
  let underlyingDisposed = false;
  class CancelableLoader extends WebGLTextureLoaderAsyncHashCache<number> {
    override canLoad(input: unknown) {
      return typeof input === "number";
    }
    override inputHash(input: number) {
      return input;
    }
    override loadNoCache(_input: number) {
      return {
        promise: new Promise<{
          texture: WebGLTexture;
          width: number;
          height: number;
        }>(() => {}),
        dispose: () => {
          underlyingDisposed = true;
        },
      };
    }
  }
  const loader = new CancelableLoader(mockGL());
  loader.load(42);
  loader.cancelLoad(42);
  expect(underlyingDisposed).toBe(true);
  // After cancel, a fresh load() must call loadNoCache again.
  underlyingDisposed = false;
  loader.load(42);
  expect(underlyingDisposed).toBe(false);
});

test("dispose during pending load: pending load resolves but result is dropped", async () => {
  let resolveLoad!: (v: { texture: WebGLTexture; width: number; height: number }) => void;
  class SlowLoader extends WebGLTextureLoaderAsyncHashCache<number> {
    override canLoad(input: unknown) {
      return typeof input === "number";
    }
    override inputHash(input: number) {
      return input;
    }
    override loadNoCache(_input: number) {
      return {
        promise: new Promise<{
          texture: WebGLTexture;
          width: number;
          height: number;
        }>((r) => {
          resolveLoad = r;
        }),
        dispose: () => {},
      };
    }
  }
  const loader = new SlowLoader(mockGL());
  const p = loader.load(42);
  loader.dispose();
  resolveLoad({
    texture: {} as WebGLTexture,
    width: 1,
    height: 1,
  });
  // The promise should never resolve (dispose drops the result).
  const winner = await Promise.race([
    p.then(() => "resolved"),
    new Promise((r) => setTimeout(r, 10, "timeout")),
  ]);
  expect(winner).toBe("timeout");
});

test("dispose deletes every cached texture exactly once", async () => {
  const deleted: WebGLTexture[] = [];
  const loader = new FakeLoader(mockGL(deleted));
  const a = await loader.load(1);
  const b = await loader.load(2);
  loader.dispose();
  expect(deleted).toEqual([a.texture, b.texture]);
});

test("loadNoCache rejection propagates", async () => {
  class FailingLoader extends WebGLTextureLoaderAsyncHashCache<number> {
    override canLoad(input: unknown) {
      return typeof input === "number";
    }
    override inputHash(input: number) {
      return input;
    }
    override loadNoCache(_input: number) {
      return {
        promise: Promise.reject(new Error("boom")),
        dispose: () => {},
      };
    }
  }
  const loader = new FailingLoader(mockGL());
  await expect(loader.load(42)).rejects.toThrow(/boom/);
});

test("a failed load leaves no dangling cache entry and can be retried", async () => {
  let calls = 0;
  class FlakyLoader extends WebGLTextureLoaderAsyncHashCache<number> {
    override canLoad(input: unknown) {
      return typeof input === "number";
    }
    override inputHash(input: number) {
      return input;
    }
    override loadNoCache(input: number) {
      calls++;
      if (calls === 1) {
        return { promise: Promise.reject(new Error("boom")), dispose: () => {} };
      }
      return {
        promise: Promise.resolve({
          texture: { id: input } as unknown as WebGLTexture,
          width: 2,
          height: 2,
        }),
        dispose: () => {},
      };
    }
  }
  const loader = new FlakyLoader(mockGL());
  await expect(loader.load(42)).rejects.toThrow(/boom/);
  expect(loader.promises.size).toBe(0);
  expect(loader.disposes.size).toBe(0);
  expect(loader.get(42)).toBeUndefined();
  const res = await loader.load(42);
  expect(calls).toBe(2);
  expect(loader.get(42)).toBe(res);
  loader.dispose();
});

test("cancel after success releases the cached texture and reload re-fetches", async () => {
  const deleted: WebGLTexture[] = [];
  const loader = new FakeLoader(mockGL(deleted));
  const res = await loader.load(42);
  loader.cancelLoad(42);
  expect(deleted).toEqual([res.texture]);
  expect(loader.get(42)).toBeUndefined();
  const res2 = await loader.load(42);
  expect(loader.loadNoCacheCalls).toBe(2);
  expect(res2).not.toBe(res);
  loader.dispose();
});

test("late resolution after cancel is dropped and its texture is deleted", async () => {
  const deleted: WebGLTexture[] = [];
  let resolveLoad!: (v: { texture: WebGLTexture; width: number; height: number }) => void;
  class SlowLoader extends WebGLTextureLoaderAsyncHashCache<number> {
    override canLoad(input: unknown) {
      return typeof input === "number";
    }
    override inputHash(input: number) {
      return input;
    }
    override loadNoCache(_input: number) {
      return {
        promise: new Promise<{
          texture: WebGLTexture;
          width: number;
          height: number;
        }>((r) => {
          resolveLoad = r;
        }),
        dispose: () => {},
      };
    }
  }
  const loader = new SlowLoader(mockGL(deleted));
  const p = loader.load(42);
  p.catch(() => {}); // waiters may observe, but must never get a texture
  loader.cancelLoad(42);
  const staleTexture = { id: "stale" } as unknown as WebGLTexture;
  resolveLoad({ texture: staleTexture, width: 1, height: 1 });
  await new Promise((r) => setTimeout(r, 10));
  expect(loader.get(42)).toBeUndefined();
  expect(loader.results.size).toBe(0);
  expect(deleted).toEqual([staleTexture]);
  loader.dispose();
});

test("a stale load does not overwrite a newer load for the same input", async () => {
  const resolvers: Array<(v: { texture: WebGLTexture; width: number; height: number }) => void> =
    [];
  class SlowLoader extends WebGLTextureLoaderAsyncHashCache<number> {
    override canLoad(input: unknown) {
      return typeof input === "number";
    }
    override inputHash(input: number) {
      return input;
    }
    override loadNoCache(input: number) {
      return {
        promise: new Promise<{
          texture: WebGLTexture;
          width: number;
          height: number;
        }>((r) => {
          resolvers.push(r);
        }),
        dispose: () => {},
      };
    }
  }
  const loader = new SlowLoader(mockGL());
  const p1 = loader.load(42);
  p1.catch(() => {});
  loader.cancelLoad(42);
  const p2 = loader.load(42);
  expect(p2).not.toBe(p1);
  // The stale (first) request resolves after the newer one was issued.
  resolvers[0]({ texture: { id: "old" } as unknown as WebGLTexture, width: 1, height: 1 });
  resolvers[1]({ texture: { id: "new" } as unknown as WebGLTexture, width: 1, height: 1 });
  const res = await p2;
  expect(res.texture).toMatchObject({ id: "new" });
  expect(loader.get(42)).toBe(res);
  loader.dispose();
});

test("dispose is idempotent and never double-deletes textures", async () => {
  const deleted: WebGLTexture[] = [];
  const loader = new FakeLoader(mockGL(deleted));
  const a = await loader.load(1);
  loader.dispose();
  loader.dispose();
  expect(deleted).toEqual([a.texture]);
});

test("load after dispose rejects and starts no underlying work", async () => {
  const loader = new FakeLoader(mockGL());
  loader.dispose();
  await expect(loader.load(42)).rejects.toThrow(/dispose/);
  expect(loader.loadNoCacheCalls).toBe(0);
});

test("rejection of an abandoned load is not an unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    let rejectLoad!: (e: Error) => void;
    class FailingSlowLoader extends WebGLTextureLoaderAsyncHashCache<number> {
      override canLoad(input: unknown) {
        return typeof input === "number";
      }
      override inputHash(input: number) {
        return input;
      }
      override loadNoCache(_input: number) {
        return {
          promise: new Promise<never>((_res, rej) => {
            rejectLoad = rej;
          }),
          dispose: () => {},
        };
      }
    }
    const loader = new FailingSlowLoader(mockGL());
    loader.load(42); // intentionally not awaited: the load is abandoned
    loader.cancelLoad(42);
    rejectLoad(new Error("late failure after cancel"));
    loader.load(43); // intentionally not awaited: abandoned by dispose
    loader.dispose();
    rejectLoad(new Error("late failure after dispose"));
    await new Promise((r) => setTimeout(r, 20));
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("load/cancel/dispose rounds keep no growing state and delete every created texture", async () => {
  const deleted: WebGLTexture[] = [];
  let created = 0;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    class RoundLoader extends WebGLTextureLoaderAsyncHashCache<number> {
      override canLoad(input: unknown) {
        return typeof input === "number";
      }
      override inputHash(input: number) {
        return input;
      }
      override loadNoCache(input: number) {
        created++;
        return {
          promise: Promise.resolve({
            texture: { id: `${input}#${created}` } as unknown as WebGLTexture,
            width: 1,
            height: 1,
          }),
          dispose: () => {},
        };
      }
    }
    for (let round = 0; round < 5; round++) {
      const loader = new RoundLoader(mockGL(deleted));
      // oxlint-disable-next-line no-await-in-loop -- rounds are sequential on purpose
      await loader.load(1); // resolves and caches
      const pending = loader.load(2); // canceled while pending
      pending.catch(() => {});
      loader.cancelLoad(2);
      loader.load(3); // still pending at dispose time
      loader.cancelLoad(1); // cancel an already-cached result
      loader.dispose();
      expect(loader.promises.size).toBe(0);
      expect(loader.results.size).toBe(0);
      expect(loader.disposes.size).toBe(0);
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(deleted.length).toBe(created);
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
