// This PC's memory, GPU and disk, and whether a local model fits them.
// No VS Code imports: checkFit() is unit-tested with plain Node.

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const GB = 1024 ** 3;

export interface Gpu {
  name: string;
  /** Dedicated video memory in bytes (shared memory on Apple Silicon). */
  vram: number;
}

export interface Specs {
  /** Installed RAM in bytes. */
  ram: number;
  /** The GPU with the most memory, if one was found. */
  gpu?: Gpu;
  /** Free disk where Ollama keeps models, in bytes (undefined if unknown). */
  diskFree?: number;
  /** Apple Silicon: the GPU uses the same memory as the CPU. */
  unified: boolean;
}

export type FitLevel = 'ok' | 'slow' | 'no' | 'unknown';

export interface Fit {
  level: FitLevel;
  /** One sentence for the panel. */
  text: string;
  /** "Needs about 7.5 GB memory, 6.6 GB disk". */
  needs: string;
  /** "This PC: 15 GB RAM, NVIDIA GeForce RTX 3050 (6 GB), 336 GB free disk". */
  has: string;
}

/** Memory a model needs to run: its weights plus room for an 8K-token chat (context cache, runtime). */
export function memoryNeeded(sizeBytes: number): number {
  return sizeBytes * 1.15 + 1 * GB;
}

/** Download size estimated from the name, when the registry can't tell: "qwen3:8b" → ~5 GB (4-bit). */
export function sizeFromName(model: string): number | undefined {
  const m = model.toLowerCase().match(/(?:^|[:\-_])(?:e)?(\d+(?:\.\d+)?)([bm])(?=$|[\-_:])/);
  if (!m) return undefined;
  const params = parseFloat(m[1]) * (m[2] === 'b' ? 1e9 : 1e6);
  return params * 0.62; // about 4.9 bits per weight at Ollama's default q4_K_M
}

const gb = (n: number) => `${n >= 10 * GB ? Math.round(n / GB) : Math.round((n / GB) * 10) / 10} GB`;

/** Whether a model of `sizeBytes` can run on this PC, and why not. */
export function checkFit(specs: Specs, sizeBytes: number | undefined): Fit {
  const gpu = specs.unified
    ? { name: 'Apple GPU (shared memory)', vram: specs.ram * 0.7 }
    : specs.gpu && specs.gpu.vram >= 1 * GB
    ? specs.gpu
    : undefined;
  const has =
    `This PC: ${gb(specs.ram)} RAM` +
    (specs.unified ? ' (shared with the GPU)' : gpu ? `, ${gpu.name} (${gb(gpu.vram)} video memory)` : ', no graphics card found') +
    (specs.diskFree !== undefined ? `, ${gb(specs.diskFree)} free disk` : '');
  if (!sizeBytes) {
    return { level: 'unknown', text: "Couldn't find this model's size, so AI Coder can't tell if your PC can run it.", needs: '', has };
  }
  const need = memoryNeeded(sizeBytes);
  const needs = `Needs about ${gb(need)} of memory (RAM + video memory) and ${gb(sizeBytes)} of disk; full speed needs a GPU with ${gb(need)}.`;
  if (specs.diskFree !== undefined && sizeBytes > specs.diskFree - 1 * GB) {
    return { level: 'no', text: `Your PC doesn't have enough disk space for this model: it needs ${gb(sizeBytes)}, ${gb(specs.diskFree)} is free.`, needs, has };
  }
  if (gpu && need <= gpu.vram) {
    return { level: 'ok', text: `Your PC can run this at full speed: it fits in ${gpu.name}'s ${gb(gpu.vram)}.`, needs, has };
  }
  // Leave a quarter of RAM for Windows, VS Code and the rest.
  const usable = (specs.unified ? 0 : gpu?.vram ?? 0) + specs.ram * (specs.unified ? 0.7 : 0.75);
  if (need <= usable) {
    return {
      level: 'slow',
      text: gpu
        ? `Your PC can run this, but slowly: it needs about ${gb(need)} and your GPU has ${gb(gpu.vram)}, so part of it runs on the CPU.`
        : `Your PC can run this only on the CPU (no graphics card found), so replies will be slow.`,
      needs,
      has,
    };
  }
  return {
    level: 'no',
    text:
      `Your PC doesn't have the capacity to run this model. It needs about ${gb(need)} of memory ` +
      `(RAM + GPU video memory); this PC can give it about ${gb(usable)}. Choose a smaller size.`,
    needs,
    has,
  };
}

// ---- reading this PC's specs ------------------------------------------------------------

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 8000, windowsHide: true }, (err, stdout) => resolve(err ? '' : String(stdout)));
  });
}

/** The GPU with the most video memory. */
async function findGpu(): Promise<Gpu | undefined> {
  const gpus: Gpu[] = [];
  // NVIDIA, any OS (may need admin on some Windows laptops: then the registry below answers).
  const smi = await run('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits']);
  for (const line of smi.split(/\r?\n/)) {
    const [name, mib] = line.split(',').map((s) => s.trim());
    if (name && Number(mib) > 0) gpus.push({ name, vram: Number(mib) * 1024 * 1024 });
  }
  if (!gpus.length && process.platform === 'win32') {
    // The driver's own 64-bit memory size (WMI's AdapterRAM stops at 4 GB).
    const ps =
      "Get-ItemProperty 'HKLM:\\SYSTEM\\ControlSet001\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\0*' -ErrorAction SilentlyContinue | " +
      "ForEach-Object { '{0}|{1}' -f $_.DriverDesc, $_.'HardwareInformation.qwMemorySize' }";
    const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps]);
    for (const line of out.split(/\r?\n/)) {
      const [name, bytes] = line.split('|');
      if (name?.trim() && Number(bytes) > 0) gpus.push({ name: name.trim(), vram: Number(bytes) });
    }
  }
  if (!gpus.length && process.platform === 'linux') {
    // AMD on Linux.
    try {
      for (const card of fs.readdirSync('/sys/class/drm')) {
        const f = `/sys/class/drm/${card}/device/mem_info_vram_total`;
        if (fs.existsSync(f)) gpus.push({ name: 'AMD GPU', vram: Number(fs.readFileSync(f, 'utf8').trim()) });
      }
    } catch {
      // no /sys
    }
  }
  return gpus.sort((a, b) => b.vram - a.vram)[0];
}

/** Free space on the disk that holds Ollama's models folder. */
function diskFree(): Promise<number | undefined> {
  let dir = process.env.OLLAMA_MODELS || path.join(os.homedir(), '.ollama', 'models');
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  return new Promise((resolve) => {
    if (typeof fs.statfs !== 'function') return resolve(undefined);
    fs.statfs(dir, (err, s) => resolve(err ? undefined : s.bavail * s.bsize));
  });
}

let cached: { at: number; specs: Promise<Specs> } | undefined;

/** This PC's specs (read once a minute at most). */
export function getSpecs(): Promise<Specs> {
  if (!cached || Date.now() - cached.at > 60_000) {
    const unified = process.platform === 'darwin' && process.arch === 'arm64';
    cached = {
      at: Date.now(),
      specs: Promise.all([unified ? Promise.resolve(undefined) : findGpu(), diskFree()]).then(([gpu, free]) => ({
        ram: os.totalmem(),
        gpu,
        diskFree: free,
        unified,
      })),
    };
  }
  return cached.specs;
}
