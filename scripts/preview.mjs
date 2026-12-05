import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { startStaticServer } from './serve-dist.mjs';

process.env.TMPDIR = '/tmp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(PROJECT_ROOT, 'dist');
const DEFAULT_OUT_DIR =
  '/home/artem/.t3/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/brain/1ba24c7b-6a9b-4b91-a573-fe74330b96a1';

const DEFAULT_TIMESTAMPS = [0.0, 4.0, 9.0, 15.0, 21.0, 25.5, 29.0];
const EXPECTED_DURATION = 30.0;

function parseArgs(argv) {
  const opts = {
    outDir: DEFAULT_OUT_DIR,
    prefix: 'preview',
    width: 1920,
    height: 1080,
    timestamps: DEFAULT_TIMESTAMPS,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out' && argv[i + 1]) opts.outDir = argv[++i];
    else if (arg === '--prefix' && argv[i + 1]) opts.prefix = argv[++i];
    else if (arg === '--width' && argv[i + 1]) opts.width = Number(argv[++i]);
    else if (arg === '--height' && argv[i + 1]) opts.height = Number(argv[++i]);
    else if (arg === '--times' && argv[i + 1]) {
      opts.timestamps = argv[++i].split(',').map((s) => Number(s.trim()));
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  await fs.mkdir(opts.outDir, { recursive: true });

  const { url, close } = await startStaticServer(DIST_DIR);
  console.log(`[preview] Serving ${DIST_DIR} at ${url}`);

  const errors = [];
  let browser;

  try {
    browser = await chromium.launch({
      executablePath: '/usr/bin/google-chrome',
      headless: true,
      args: [
        '--use-gl=angle',
        '--use-angle=gl-egl',
        '--enable-webgl',
        '--ignore-gpu-blocklist',
        '--no-sandbox',
        '--disable-dev-shm-usage',
      ],
    });

    const context = await browser.newContext({
      viewport: { width: opts.width, height: opts.height },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();

    page.on('console', (msg) => {
      const type = msg.type();
      const text = msg.text();
      if (type === 'error') {
        errors.push(`console.error: ${text}`);
        console.error(`[browser console.error] ${text}`);
      } else if (type === 'warning') {
        console.warn(`[browser console.warn] ${text}`);
      } else {
        console.log(`[browser console.${type}] ${text}`);
      }
    });

    page.on('pageerror', (err) => {
      errors.push(`pageerror: ${err.message}`);
      console.error(`[browser pageerror] ${err.stack || err.message}`);
    });

    page.on('requestfailed', (req) => {
      errors.push(`requestfailed: ${req.url()} (${req.failure()?.errorText})`);
      console.error(`[browser requestfailed] ${req.url()} - ${req.failure()?.errorText}`);
    });

    page.on('response', (res) => {
      if (res.status() >= 400) {
        errors.push(`HTTP ${res.status()}: ${res.url()}`);
        console.error(`[browser HTTP ${res.status()}] ${res.url()}`);
      }
    });

    const targetUrl = `${url}/?capture=1`;
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForFunction(() => window.__ready === true, { timeout: 30000 });

    const diag = await page.evaluate(() => {
      const probe = document.createElement('canvas');
      const gl = probe.getContext('webgl2');
      let gpu = null;
      if (gl) {
        const dbg = gl.getExtension('WEBGL_debug_renderer_info');
        gpu = {
          version: gl.getParameter(gl.VERSION),
          renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
          vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
          extColorBufferFloat: Boolean(gl.getExtension('EXT_color_buffer_float')),
        };
        gl.getExtension('WEBGL_lose_context')?.loseContext();
      }
      const mainCanvas = document.getElementById('canvas');
      const rect = mainCanvas ? mainCanvas.getBoundingClientRect() : null;
      return {
        gpu,
        info: window.__info || null,
        canvasSize: mainCanvas ? { w: mainCanvas.width, h: mainCanvas.height } : null,
        canvasRect: rect ? { w: rect.width, h: rect.height } : null,
      };
    });

    console.log('[preview] Diagnostics:', JSON.stringify(diag, null, 2));
    if (!diag.gpu) {
      throw new Error('WebGL2 failed to initialize in headless Chrome!');
    }
    const reportedDuration = Number(diag.info?.duration);
    if (!Number.isFinite(reportedDuration) || Math.abs(reportedDuration - EXPECTED_DURATION) > 1e-6) {
      throw new Error(
        `Expected window.__info.duration === ${EXPECTED_DURATION}, got ${diag.info?.duration}`
      );
    }

    for (const t of opts.timestamps) {
      const t0 = performance.now();
      await page.evaluate((time) => {
        if (typeof window.__setTime !== 'function') {
          throw new Error('window.__setTime is not defined');
        }
        window.__setTime(time);
      }, t);

      const label = t.toFixed(1).padStart(4, '0');
      const filename = `${opts.prefix}-t${label}.png`;
      const outPath = path.join(opts.outDir, filename);

      await page.screenshot({ path: outPath, type: 'png' });
      const elapsed = (performance.now() - t0).toFixed(1);
      const stat = await fs.stat(outPath);
      console.log(`[preview] t=${t.toFixed(1)}s -> ${outPath} (${(stat.size / 1024).toFixed(1)} KB, ${elapsed} ms)`);
    }

    if (errors.length > 0) {
      throw new Error(`Encountered ${errors.length} browser error(s):\n${errors.join('\n')}`);
    }
    console.log('[preview] All preview frames captured cleanly with zero errors.');
  } finally {
    if (browser) await browser.close();
    await close();
  }
}

main().catch((err) => {
  console.error('[preview] FATAL:', err);
  process.exit(1);
});
