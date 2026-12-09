import { defineConfig } from '@playwright/test';

// What only a real browser can say: that what is asked of the API reaches the
// canvas. `pnpm test:e2e`, with the Chrome installed on this machine, whose GPU
// is the one these skies are drawn on. (Not in the Pages workflow, whose runner
// has neither.) The ANGLE backend is platform-specific: the macOS metal flag on
// Windows makes Chrome fall back to the software Basic Render Driver, where the
// largest shaders fail; d3d11 is the Windows default and gl the Linux one.
const angleBackend = process.platform === 'darwin' ? 'metal' : process.platform === 'win32' ? 'd3d11' : 'gl';

export default defineConfig({
  testDir: 'e2e',
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: {
    channel: 'chrome',
    launchOptions: { args: [`--use-angle=${angleBackend}`, '--ignore-gpu-blocklist', '--enable-webgl'] },
  },
});
