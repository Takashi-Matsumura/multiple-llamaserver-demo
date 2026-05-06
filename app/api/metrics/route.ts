import { exec } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";

export const dynamic = "force-dynamic";

const execAsync = promisify(exec);

const PORTS = ["8080", "8081"] as const;
type Port = (typeof PORTS)[number];

type ServerMetrics = {
  pid: number | null;
  cpu: number | null;
  rssKb: number | null;
  nCtx: number | null;
  isProcessing: boolean;
  predictedTokensPerSec: number | null;
  promptTokensPerSec: number | null;
  tokensPredictedTotal: number | null;
  promptTokensTotal: number | null;
};

type Slot = { n_ctx?: number; is_processing?: boolean };

type CpuUsage = { user: number; sys: number; idle: number };
type Memory = {
  total: number;
  used: number;
  wired: number;
  active: number;
  compressed: number;
  cached: number;
  free: number;
};
type Swap = { totalMB: number; usedMB: number };
type Gpu = {
  utilization: number;
  tiler: number | null;
  renderer: number | null;
  memoryBytes: number | null;
};
type CpuCores = { perf: number | null; eff: number | null; total: number };

async function getPid(port: Port): Promise<number | null> {
  try {
    const { stdout } = await execAsync(`lsof -nP -iTCP:${port} -sTCP:LISTEN -t`);
    const pid = parseInt(stdout.trim().split("\n")[0] ?? "", 10);
    return Number.isFinite(pid) ? pid : null;
  } catch {
    return null;
  }
}

// "[DD-]HH:MM:SS.ss" or "MM:SS.ss" → milliseconds
function parsePsTime(s: string): number | null {
  const m = s.match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/);
  if (!m) return null;
  const days = m[1] ? parseInt(m[1], 10) : 0;
  const hours = m[2] ? parseInt(m[2], 10) : 0;
  const minutes = parseInt(m[3], 10);
  const seconds = parseFloat(m[4]);
  return ((days * 24 + hours) * 3600 + minutes * 60 + seconds) * 1000;
}

const procHistory = new Map<number, { cpuMs: number; sampledAtMs: number }>();

async function getProcStats(
  pid: number,
): Promise<{ cpu: number | null; rssKb: number } | null> {
  try {
    const { stdout } = await execAsync(`ps -o rss=,time= -p ${pid}`);
    const parts = stdout.trim().split(/\s+/);
    const rssKb = Number(parts[0]);
    const cpuMs = parts[1] ? parsePsTime(parts[1]) : null;
    if (!Number.isFinite(rssKb)) return null;

    const now = Date.now();
    let cpu: number | null = null;
    if (cpuMs != null) {
      const prev = procHistory.get(pid);
      if (prev && now > prev.sampledAtMs) {
        const dt = now - prev.sampledAtMs;
        const dCpu = cpuMs - prev.cpuMs;
        if (dt > 0 && dCpu >= 0) cpu = (dCpu / dt) * 100;
      }
      procHistory.set(pid, { cpuMs, sampledAtMs: now });
    }
    return { cpu, rssKb };
  } catch {
    return null;
  }
}

function parsePrometheus(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const sp = line.indexOf(" ");
    if (sp < 0) continue;
    const name = line.slice(0, sp).split("{")[0];
    const value = Number(line.slice(sp + 1));
    if (Number.isFinite(value)) out[name] = value;
  }
  return out;
}

async function fetchJson<T>(url: string): Promise<T | null> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return null;
    return (await r.json()) as T;
  } catch {
    return null;
  }
}

async function fetchText(url: string): Promise<string | null> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return null;
    return await r.text();
  } catch {
    return null;
  }
}

async function getCpuUsage(): Promise<CpuUsage | null> {
  try {
    const { stdout } = await execAsync("top -l 1 -n 0");
    const m = stdout.match(
      /CPU usage:\s+([\d.]+)% user,\s+([\d.]+)% sys,\s+([\d.]+)% idle/,
    );
    if (!m) return null;
    return { user: Number(m[1]), sys: Number(m[2]), idle: Number(m[3]) };
  } catch {
    return null;
  }
}

async function getMemory(): Promise<Memory | null> {
  try {
    const [vmRes, pageRes] = await Promise.all([
      execAsync("vm_stat"),
      execAsync("sysctl -n hw.pagesize"),
    ]);
    const pageSize = parseInt(pageRes.stdout.trim(), 10);
    if (!Number.isFinite(pageSize)) return null;
    const lines = vmRes.stdout.split("\n");
    const get = (key: string): number => {
      const re = new RegExp(`${key}:\\s+(\\d+)`);
      for (const l of lines) {
        const m = l.match(re);
        if (m) return parseInt(m[1], 10);
      }
      return 0;
    };
    const free = get("Pages free") * pageSize;
    const active = get("Pages active") * pageSize;
    const inactive = get("Pages inactive") * pageSize;
    const speculative = get("Pages speculative") * pageSize;
    const wired = get("Pages wired down") * pageSize;
    const compressed = get("Pages occupied by compressor") * pageSize;
    const cached = inactive + speculative;
    const used = wired + active + compressed;
    return {
      total: os.totalmem(),
      used,
      wired,
      active,
      compressed,
      cached,
      free,
    };
  } catch {
    return null;
  }
}

async function getSwap(): Promise<Swap | null> {
  try {
    const { stdout } = await execAsync("sysctl -n vm.swapusage");
    const m = stdout.match(/total = ([\d.]+)M\s+used = ([\d.]+)M/);
    if (!m) return null;
    return { totalMB: Number(m[1]), usedMB: Number(m[2]) };
  } catch {
    return null;
  }
}

async function getGpu(): Promise<Gpu | null> {
  try {
    const { stdout } = await execAsync("ioreg -r -d 1 -w 0 -c IOAccelerator");
    const dev = stdout.match(/"Device Utilization %"=(\d+)/);
    if (!dev) return null;
    const tiler = stdout.match(/"Tiler Utilization %"=(\d+)/);
    const renderer = stdout.match(/"Renderer Utilization %"=(\d+)/);
    const inUse = stdout.match(/"In use system memory"=(\d+)/);
    return {
      utilization: Number(dev[1]),
      tiler: tiler ? Number(tiler[1]) : null,
      renderer: renderer ? Number(renderer[1]) : null,
      memoryBytes: inUse ? Number(inUse[1]) : null,
    };
  } catch {
    return null;
  }
}

async function getCpuCores(): Promise<CpuCores> {
  try {
    const { stdout } = await execAsync(
      "sysctl -n hw.perflevel0.physicalcpu hw.perflevel1.physicalcpu hw.physicalcpu",
    );
    const lines = stdout
      .trim()
      .split("\n")
      .map((s) => parseInt(s, 10));
    if (lines.length >= 3) {
      return { perf: lines[0], eff: lines[1], total: lines[2] };
    }
  } catch {}
  return { perf: null, eff: null, total: os.cpus().length };
}

async function getServerMetrics(port: Port): Promise<ServerMetrics> {
  const pid = await getPid(port);
  const [proc, metricsText, slots] = await Promise.all([
    pid != null ? getProcStats(pid) : Promise.resolve(null),
    fetchText(`http://localhost:${port}/metrics`),
    fetchJson<Slot[]>(`http://localhost:${port}/slots`),
  ]);

  const m = metricsText ? parsePrometheus(metricsText) : {};
  let nCtx: number | null = null;
  let isProcessing = false;
  if (Array.isArray(slots) && slots.length > 0) {
    const first = slots[0];
    nCtx = typeof first.n_ctx === "number" ? first.n_ctx : null;
    isProcessing = slots.some((s) => s.is_processing === true);
  }

  return {
    pid,
    cpu: proc?.cpu ?? null,
    rssKb: proc?.rssKb ?? null,
    nCtx,
    isProcessing,
    predictedTokensPerSec: m["llamacpp:predicted_tokens_seconds"] ?? null,
    promptTokensPerSec: m["llamacpp:prompt_tokens_seconds"] ?? null,
    tokensPredictedTotal: m["llamacpp:tokens_predicted_total"] ?? null,
    promptTokensTotal: m["llamacpp:prompt_tokens_total"] ?? null,
  };
}

export async function GET() {
  const [serverResults, cpu, memory, swap, gpu, cores] = await Promise.all([
    Promise.all(PORTS.map((p) => getServerMetrics(p))),
    getCpuUsage(),
    getMemory(),
    getSwap(),
    getGpu(),
    getCpuCores(),
  ]);
  const servers = Object.fromEntries(
    PORTS.map((p, i) => [p, serverResults[i]]),
  ) as Record<Port, ServerMetrics>;

  return Response.json({
    system: {
      cores,
      loadAvg: os.loadavg(),
      cpu,
      memory,
      swap,
      gpu,
    },
    servers,
  });
}
