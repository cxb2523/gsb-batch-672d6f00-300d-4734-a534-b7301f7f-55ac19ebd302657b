import { describe, expect, it, vi } from 'vitest';
import { createRenderer, type WebGLManager } from '../../packages/core/src/renderer/renderer';
import { createSurface } from '../../packages/core/src/renderer/surface';
import { DEFAULT_VS_SHADER } from '../../packages/core/src/defaults';
import { getOrThrow } from '../../packages/core/src/fx/result';

const red = 'precision mediump float; void main() { gl_FragColor = vec4(1., 0., 0., 1.); }';
const green = 'precision mediump float; void main() { gl_FragColor = vec4(0., 1., 0., 1.); }';
const blue = 'precision mediump float; void main() { gl_FragColor = vec4(0., 0., 1., 1.); }';
const colorUniform = `precision mediump float;
uniform vec3 u_color;
void main() { gl_FragColor = vec4(u_color, 1.0); }`;
const clock = `precision mediump float;
uniform float u_time;
void main() { gl_FragColor = vec4(u_time, 0.0, 0.0, 1.0); }`;

/** Renders into a fresh surface whose GL pixels the tests read back directly. */
function harness() {
	const canvas = new OffscreenCanvas(1, 1);
	const surface = getOrThrow(createSurface(canvas));
	const create = (shader: string, width: number, height: number): WebGLManager => {
		const renderer = createRenderer(surface);
		getOrThrow(renderer.setVertexShader(DEFAULT_VS_SHADER));
		getOrThrow(renderer.setFragmentShaders([shader]));
		getOrThrow(renderer.setupWholeScreenQuad());
		getOrThrow(renderer.resize(width, height));
		return renderer;
	};
	const read = (x: number, y: number) => {
		const data = new Uint8Array(4);
		surface.gl.readPixels(x, y, 1, 1, surface.gl.RGBA, surface.gl.UNSIGNED_BYTE, data);
		return Array.from(data);
	};
	return { canvas, surface, create, read };
}

describe('multi-canvas isolation on a shared context', () => {
	it('keeps each renderer painting inside its own non-overlapping tile', () => {
		const { surface, create, read } = harness();
		const big = create(red, 32, 32);
		const small = create(green, 4, 4);
		try {
			expect(surface.canvas.width).toBe(32);
			expect(surface.canvas.height).toBe(64);
			// The small tile occupies the row below the 32px tile and only contains green.
			expect(read(0, 32)).toEqual([0, 255, 0, 255]);
			expect(read(3, 35)).toEqual([0, 255, 0, 255]);
			// One pixel past the small tile stays cleared rather than bleeding the big tile's red.
			expect(read(4, 32)).toEqual([0, 0, 0, 0]);
			// The big tile is untouched by painting the small one.
			expect(read(0, 0)).toEqual([255, 0, 0, 255]);
			expect(read(31, 31)).toEqual([255, 0, 0, 255]);
		} finally {
			big.destroy();
			small.destroy();
		}
	});

	it('resizing one canvas does not move or clear another canvas frame', () => {
		const { create, read } = harness();
		const first = create(red, 8, 8);
		const second = create(blue, 8, 8);
		try {
			expect(read(0, 0)).toEqual([255, 0, 0, 255]);
			expect(read(0, 8)).toEqual([0, 0, 255, 255]);
			// Growing the first renderer reallocates the backing canvas; the second must self-heal.
			getOrThrow(first.resize(16, 16));
			expect(read(0, 0)).toEqual([255, 0, 0, 255]);
			// The second tile was repainted into its new location with the same blue frame.
			expect(read(0, 16)).toEqual([0, 0, 255, 255]);
		} finally {
			first.destroy();
			second.destroy();
		}
	});

	it('a failed shader switch keeps the previous usable frame and its uploaded uniforms', () => {
		const { create, read } = harness();
		const renderer = create(colorUniform, 8, 8);
		const other = create(green, 8, 8);
		try {
			getOrThrow(renderer.updateUniform('u_color', [0, 1, 0]));
			getOrThrow(renderer.paintCanvas());
			// Locate this renderer's tile: it is the first row.
			expect(read(0, 0)).toEqual([0, 255, 0, 255]);
			const failure = renderer.setFragmentShaders(['this is not valid GLSL']);
			expect(failure._tag).toBe('Err');
			// The old program still renders the last known frame; the uniform value was not lost.
			getOrThrow(renderer.paintCanvas());
			expect(read(0, 0)).toEqual([0, 255, 0, 255]);
			expect(other.paintCanvas()._tag).toBe('Ok');
		} finally {
			renderer.destroy();
			other.destroy();
		}
	});

	it('pauses one renderer without stopping another renderer clock', async () => {
		const canvas = new OffscreenCanvas(1, 1);
		const surface = getOrThrow(createSurface(canvas));
		const make = () => {
			const renderer = createRenderer(surface);
			getOrThrow(renderer.setVertexShader(DEFAULT_VS_SHADER));
			getOrThrow(renderer.setFragmentShaders([clock]));
			getOrThrow(renderer.setupWholeScreenQuad());
			getOrThrow(renderer.resize(4, 4));
			return renderer;
		};
		const paused = make();
		const running = make();
		const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
		try {
			getOrThrow(paused.setPaused(true));
			// Discard paints from the initial setup so only steady-state frames are counted.
			getOrThrow(paused.takeStats());
			const statsBefore = getOrThrow(running.takeStats());
			await wait(300);
			const statsAfter = getOrThrow(running.takeStats());
			// The neighbour keeps animating while the other renderer is paused.
			expect(statsAfter.paints).toBeGreaterThan(statsBefore.paints);
			const pausedStats = getOrThrow(paused.takeStats());
			expect(pausedStats.paused).toBe(true);
			expect(pausedStats.paints).toBe(0);
		} finally {
			paused.destroy();
			running.destroy();
		}
	});

	it('does not re-create resources or re-upload unchanged uniforms across frames', () => {
		const canvas = new OffscreenCanvas(1, 1);
		const surface = getOrThrow(createSurface(canvas));
		const gl = surface.gl;
		const renderer = createRenderer(surface);
		getOrThrow(renderer.setVertexShader(DEFAULT_VS_SHADER));
		getOrThrow(renderer.setFragmentShaders([colorUniform]));
		getOrThrow(renderer.setupWholeScreenQuad());
		getOrThrow(renderer.resize(8, 8));
		getOrThrow(renderer.updateUniform('u_color', [1, 0, 0]));
		getOrThrow(renderer.paintCanvas());
		// Spy only after the initial upload, so steady-state frames are measured in isolation.
		const createProgram = vi.spyOn(gl, 'createProgram');
		const createShader = vi.spyOn(gl, 'createShader');
		const uniform3fv = vi.spyOn(gl, 'uniform3fv');
		try {
			for (let i = 0; i < 10; i++) getOrThrow(renderer.paintCanvas());
			// Steady-state painting allocates nothing and uploads the unchanged uniform zero times.
			expect(createProgram).not.toHaveBeenCalled();
			expect(createShader).not.toHaveBeenCalled();
			expect(uniform3fv).not.toHaveBeenCalled();
		} finally {
			createProgram.mockRestore();
			createShader.mockRestore();
			uniform3fv.mockRestore();
			renderer.destroy();
		}
	});

	it('holds a stable resource count while many frames run on several canvases', async () => {
		const canvas = new OffscreenCanvas(1, 1);
		const surface = getOrThrow(createSurface(canvas));
		const gl = surface.gl;
		const renderers = [red, green, blue].map((shader) => {
			const renderer = createRenderer(surface);
			getOrThrow(renderer.setVertexShader(DEFAULT_VS_SHADER));
			getOrThrow(renderer.setFragmentShaders([shader]));
			getOrThrow(renderer.setupWholeScreenQuad());
			getOrThrow(renderer.resize(8, 8));
			return renderer;
		});
		const createBuffer = vi.spyOn(gl, 'createBuffer');
		const createTexture = vi.spyOn(gl, 'createTexture');
		const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
		try {
			await wait(250);
			const buffers = createBuffer.mock.calls.length;
			const textures = createTexture.mock.calls.length;
			await wait(250);
			// No per-frame allocation: totals do not grow with the number of frames rendered.
			expect(createBuffer.mock.calls.length).toBe(buffers);
			expect(createTexture.mock.calls.length).toBe(textures);
		} finally {
			createBuffer.mockRestore();
			createTexture.mockRestore();
			renderers.forEach((renderer) => renderer.destroy());
		}
	});
});
