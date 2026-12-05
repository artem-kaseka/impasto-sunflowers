import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { startStaticServer } from './serve-dist.mjs';

process.env.TMPDIR = '/tmp';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const DIST_DIR = path.join(PROJECT_ROOT, 'dist');
const DEMO_DIR = path.join(PROJECT_ROOT, 'demo');
const RENDER_AUDIO_SCRIPT = path.join(__dirname, 'render-audio.mjs');

const WIDTH = 1920;
const HEIGHT = 1080;
const DURATION = 30.0;
const FPS = 60;
const TOTAL_FRAMES = 1800;
const MID_FRAME = 900; // t = 15.0s
const MAX_SIZE_BYTES = 40 * 1024 * 1024;

function parseArgs(argv) {
  const opts = {
    crf: 20,
    out: path.join(DEMO_DIR, 'impasto-sunflowers.mp4'),
    midStill: path.join(DEMO_DIR, 'impasto-sunflowers-mid.png'),
    extractDir: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--crf' && argv[i + 1]) opts.crf = Number(argv[++i]);
    else if (arg === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (arg === '--mid' && argv[i + 1]) opts.midStill = argv[++i];
    else if (arg === '--extract-dir' && argv[i + 1]) opts.extractDir = argv[++i];
  }
  return opts;
}

function runCommand(cmd, args, label) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      const s = chunk.toString();
      stdout += s;
      process.stdout.write(s);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`${label} exited with code ${code}:\n${stderr || stdout}`));
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

async function extractFrameFromMp4(mp4Path, timeSec, outPath) {
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await runCommand(
    'ffmpeg',
    [
      '-y',
      '-ss', timeSec.toFixed(3),
      '-i', mp4Path,
      '-frames:v', '1',
      '-update', '1',
      outPath,
    ],
    `ffmpeg extract t=${timeSec}s`
  );
  const stat = await fs.stat(outPath);
  console.log(`[record] Extracted t=${timeSec.toFixed(1)}s -> ${outPath} (${(stat.size / 1024).toFixed(1)} KB)`);
}

async function reencodeVideoForSize(mp4Path, targetCrf) {
  const tmpOut = `${mp4Path}.reencode-crf${targetCrf}.mp4`;
  try {
    console.log(`[record] Re-encoding video stream at CRF=${targetCrf} (copying AAC audio stream)...`);
    await runCommand(
      'ffmpeg',
      [
        '-y',
        '-i', mp4Path,
        '-map', '0:v:0',
        '-map', '0:a:0',
        '-c:v', 'libx264',
        '-profile:v', 'high',
        '-pix_fmt', 'yuv420p',
        '-crf', String(targetCrf),
        '-c:a', 'copy',
        '-movflags', '+faststart',
        tmpOut,
      ],
      `ffmpeg reencode CRF=${targetCrf}`
    );
    await fs.rename(tmpOut, mp4Path);
  } catch (err) {
    await fs.rm(tmpOut, { force: true }).catch(() => {});
    throw err;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  await fs.mkdir(path.dirname(opts.out), { recursive: true });
  await fs.mkdir(path.dirname(opts.midStill), { recursive: true });

  const tmpWavPath = path.join(path.dirname(opts.out), '.tmp-audio.wav');
  const { url, close } = await startStaticServer(DIST_DIR);
  console.log(`[record] Serving ${DIST_DIR} at ${url}`);

  const errors = [];
  let browser;
  let ffmpeg;

  try {
    console.log(`[record] Generating 30.0s 48kHz stereo soundtrack -> ${tmpWavPath}`);
    await runCommand(
      process.execPath,
      [RENDER_AUDIO_SCRIPT, '--out', tmpWavPath],
      'render-audio.mjs'
    );
    const wavStat = await fs.stat(tmpWavPath);
    console.log(`[record] Audio WAV ready: ${(wavStat.size / (1024 * 1024)).toFixed(2)} MB`);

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
      viewport: { width: WIDTH, height: HEIGHT },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        errors.push(`console.error: ${msg.text()}`);
        console.error(`[browser console.error] ${msg.text()}`);
      }
    });
    page.on('pageerror', (err) => {
      errors.push(`pageerror: ${err.message}`);
      console.error(`[browser pageerror] ${err.stack || err.message}`);
    });
    page.on('requestfailed', (req) => {
      errors.push(`requestfailed: ${req.url()} (${req.failure()?.errorText})`);
      console.error(`[browser requestfailed] ${req.url()}`);
    });
    page.on('response', (res) => {
      if (res.status() >= 400) {
        errors.push(`HTTP ${res.status()}: ${res.url()}`);
        console.error(`[browser HTTP ${res.status()}] ${res.url()}`);
      }
    });

    await page.goto(`${url}/?capture=1`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForFunction(() => window.__ready === true, { timeout: 30000 });

    const info = await page.evaluate(() => window.__info || null);
    console.log('[record] App ready:', JSON.stringify(info));
    const reportedDuration = Number(info?.duration);
    if (!Number.isFinite(reportedDuration) || Math.abs(reportedDuration - DURATION) > 1e-6) {
      throw new Error(`Expected window.__info.duration === ${DURATION}, got ${info?.duration}`);
    }

    const ffmpegArgs = [
      '-y',
      '-f', 'image2pipe',
      '-vcodec', 'png',
      '-r', String(FPS),
      '-i', '-',
      '-i', tmpWavPath,
      '-map', '0:v:0',
      '-map', '1:a:0',
      '-c:v', 'libx264',
      '-profile:v', 'high',
      '-pix_fmt', 'yuv420p',
      '-crf', String(opts.crf),
      '-c:a', 'aac',
      '-b:a', '192k',
      '-ar', '48000',
      '-ac', '2',
      '-shortest',
      '-movflags', '+faststart',
      opts.out,
    ];

    console.log(`[record] Spawning ffmpeg (CRF=${opts.crf}, ${TOTAL_FRAMES} frames @ ${FPS}fps + 48kHz stereo AAC) -> ${opts.out}`);
    ffmpeg = spawn('ffmpeg', ffmpegArgs, { stdio: ['pipe', 'inherit', 'pipe'] });

    let ffmpegStderr = '';
    ffmpeg.stderr.on('data', (chunk) => {
      ffmpegStderr += chunk.toString();
    });

    const ffmpegExit = once(ffmpeg, 'close');
    const tStartAll = performance.now();

    for (let frame = 0; frame < TOTAL_FRAMES; frame++) {
      const t = frame / FPS;
      await page.evaluate((time) => window.__setTime(time), t);
      const pngBuffer = await page.screenshot({ type: 'png' });

      if (!ffmpeg.stdin.write(pngBuffer)) {
        await once(ffmpeg.stdin, 'drain');
      }

      if ((frame + 1) % 60 === 0 || frame === TOTAL_FRAMES - 1) {
        const elapsedSec = ((performance.now() - tStartAll) / 1000).toFixed(1);
        const rate = ((frame + 1) / ((performance.now() - tStartAll) / 1000)).toFixed(1);
        console.log(`[record] Frame ${frame + 1}/${TOTAL_FRAMES} (t=${t.toFixed(2)}s) - ${elapsedSec}s elapsed (${rate} fps)`);
      }
    }

    ffmpeg.stdin.end();
    const [exitCode] = await ffmpegExit;
    if (exitCode !== 0) {
      throw new Error(`ffmpeg exited with code ${exitCode}:\n${ffmpegStderr}`);
    }

    if (errors.length > 0) {
      throw new Error(`Browser errors during recording:\n${errors.join('\n')}`);
    }

    let stat = await fs.stat(opts.out);
    let sizeMB = stat.size / (1024 * 1024);
    console.log(`[record] Initial encode (CRF=${opts.crf}): ${sizeMB.toFixed(2)} MB (${stat.size} bytes)`);

    for (const fallbackCrf of [22, 24]) {
      if (stat.size <= MAX_SIZE_BYTES) break;
      if (fallbackCrf <= opts.crf) continue;
      console.warn(`[record] Output ${sizeMB.toFixed(2)} MB exceeds 40 MB limit; re-encoding video at CRF=${fallbackCrf}...`);
      await reencodeVideoForSize(opts.out, fallbackCrf);
      stat = await fs.stat(opts.out);
      sizeMB = stat.size / (1024 * 1024);
      console.log(`[record] Re-encoded (CRF=${fallbackCrf}): ${sizeMB.toFixed(2)} MB (${stat.size} bytes)`);
    }

    if (stat.size > MAX_SIZE_BYTES) {
      throw new Error(`Output still exceeds 40 MB (${sizeMB.toFixed(2)} MB) after re-encoding!`);
    }

    // Extract mid-point still directly from final MP4 at exact t = 15.0s (frame 900)
    await extractFrameFromMp4(opts.out, MID_FRAME / FPS, opts.midStill);

    // Optionally extract verification frames directly from final MP4
    if (opts.extractDir) {
      await extractFrameFromMp4(opts.out, 4.5, path.join(opts.extractDir, 'final-t04.5.png'));
      await extractFrameFromMp4(opts.out, 15.0, path.join(opts.extractDir, 'final-t15.0.png'));
      await extractFrameFromMp4(opts.out, 26.5, path.join(opts.extractDir, 'final-t26.5.png'));
    }

    console.log(`[record] Final MP4 ready: ${opts.out} (${sizeMB.toFixed(2)} MB)`);
  } finally {
    if (browser) await browser.close();
    await close();
    await fs.rm(tmpWavPath, { force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('[record] FATAL:', err);
  process.exit(1);
});
