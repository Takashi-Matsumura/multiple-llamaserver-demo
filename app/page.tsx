"use client";

import {
  FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

type Role = "system" | "user" | "assistant";
type Msg = { role: Role; content: string };
type Port = "8080" | "8081";

const PORTS: Port[] = ["8080", "8081"];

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
type SystemMetrics = {
  cores: { perf: number | null; eff: number | null; total: number };
  loadAvg: [number, number, number];
  cpu: { user: number; sys: number; idle: number } | null;
  memory: {
    total: number;
    used: number;
    wired: number;
    active: number;
    compressed: number;
    cached: number;
    free: number;
  } | null;
  swap: { totalMB: number; usedMB: number } | null;
  gpu: {
    utilization: number;
    tiler: number | null;
    renderer: number | null;
    memoryBytes: number | null;
  } | null;
};
type MetricsResponse = {
  system: SystemMetrics;
  servers: Record<Port, ServerMetrics>;
};

export default function Home() {
  const [history8080, setHistory8080] = useState<Msg[]>([]);
  const [history8081, setHistory8081] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [temperature, setTemperature] = useState(0.7);
  const [busy, setBusy] = useState<Record<Port, boolean>>({
    "8080": false,
    "8081": false,
  });
  const [errors, setErrors] = useState<Record<Port, string | null>>({
    "8080": null,
    "8081": null,
  });
  const [models, setModels] = useState<Record<Port, string | null>>({
    "8080": null,
    "8081": null,
  });
  const [metrics, setMetrics] = useState<MetricsResponse | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const isStreaming = busy["8080"] || busy["8081"];

  useEffect(() => {
    let cancelled = false;
    fetch("/api/info")
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (cancelled || !j) return;
        setModels({
          "8080": j["8080"]?.model ?? null,
          "8081": j["8081"]?.model ?? null,
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    let active = true;
    const tick = async () => {
      try {
        const r = await fetch("/api/metrics", {
          signal: ctrl.signal,
          cache: "no-store",
        });
        if (!active || !r.ok) return;
        setMetrics((await r.json()) as MetricsResponse);
      } catch {}
    };
    tick();
    const id = setInterval(tick, 1500);
    return () => {
      active = false;
      clearInterval(id);
      ctrl.abort();
    };
  }, []);

  const setHistory = useCallback(
    (port: Port, updater: (prev: Msg[]) => Msg[]) => {
      if (port === "8080") setHistory8080(updater);
      else setHistory8081(updater);
    },
    [],
  );

  const streamOne = useCallback(
    async (port: Port, messages: Msg[], signal: AbortSignal) => {
      setBusy((b) => ({ ...b, [port]: true }));
      setErrors((e) => ({ ...e, [port]: null }));
      setHistory(port, (prev) => [...prev, { role: "assistant", content: "" }]);

      try {
        const res = await fetch("/api/chat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ target: port, messages, temperature }),
          signal,
        });

        if (!res.ok || !res.body) {
          const text = await res.text().catch(() => "");
          throw new Error(`HTTP ${res.status}: ${text || "no body"}`);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = decoder.decode(value, { stream: true });
          if (!chunk) continue;
          setHistory(port, (prev) => {
            const next = prev.slice();
            const last = next[next.length - 1];
            if (last && last.role === "assistant") {
              next[next.length - 1] = {
                role: "assistant",
                content: last.content + chunk,
              };
            }
            return next;
          });
        }
      } catch (err) {
        if ((err as Error).name === "AbortError") return;
        const msg = (err as Error).message ?? "unknown error";
        setErrors((e) => ({ ...e, [port]: msg }));
      } finally {
        setBusy((b) => ({ ...b, [port]: false }));
      }
    },
    [setHistory, temperature],
  );

  const onSubmit = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();
      const text = input.trim();
      if (!text || isStreaming) return;

      const userMsg: Msg = { role: "user", content: text };
      setInput("");

      const next8080 = [...history8080, userMsg];
      const next8081 = [...history8081, userMsg];
      setHistory8080(next8080);
      setHistory8081(next8081);

      const buildMessages = (history: Msg[]): Msg[] => {
        const sys = systemPrompt.trim();
        return sys ? [{ role: "system", content: sys }, ...history] : history;
      };

      const ctrl = new AbortController();
      abortRef.current = ctrl;
      await Promise.all([
        streamOne("8080", buildMessages(next8080), ctrl.signal),
        streamOne("8081", buildMessages(next8081), ctrl.signal),
      ]);
      abortRef.current = null;
    },
    [history8080, history8081, input, isStreaming, streamOne, systemPrompt],
  );

  const onStop = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const clearAll = useCallback(() => {
    setHistory8080([]);
    setHistory8081([]);
    setErrors({ "8080": null, "8081": null });
  }, []);

  const onClear = useCallback(() => {
    if (isStreaming) return;
    const empty = history8080.length === 0 && history8081.length === 0;
    if (!empty && !window.confirm("これまでのチャット履歴を削除します。よろしいですか？")) {
      return;
    }
    clearAll();
  }, [clearAll, history8080.length, history8081.length, isStreaming]);

  return (
    <div className="flex h-dvh flex-col bg-zinc-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100">
      <header className="border-b border-zinc-200 dark:border-zinc-800 px-4 py-3 flex items-center gap-4">
        <h1 className="text-base font-semibold">llama-server compare</h1>
        <button
          type="button"
          onClick={onClear}
          disabled={
            isStreaming ||
            (history8080.length === 0 && history8081.length === 0)
          }
          className="ml-auto text-xs px-2 py-1 rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-900 disabled:opacity-40 disabled:cursor-not-allowed"
          title="チャット履歴を削除して初期状態に戻す"
        >
          チャットをクリア
        </button>
        <details className="text-sm">
          <summary className="cursor-pointer select-none px-2 py-1 rounded hover:bg-zinc-100 dark:hover:bg-zinc-900">
            設定
          </summary>
          <div className="absolute right-4 mt-2 z-10 w-80 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-3 shadow-lg flex flex-col gap-3">
            <label className="flex flex-col gap-1">
              <span className="text-xs text-zinc-500">system prompt</span>
              <textarea
                value={systemPrompt}
                onChange={(e) => setSystemPrompt(e.target.value)}
                rows={3}
                className="rounded border border-zinc-300 dark:border-zinc-700 bg-transparent p-2 text-sm font-mono"
                placeholder="(empty)"
              />
            </label>
            <label className="flex items-center gap-2 text-xs">
              <span className="text-zinc-500 w-24">temperature</span>
              <input
                type="number"
                min={0}
                max={2}
                step={0.1}
                value={temperature}
                onChange={(e) => setTemperature(Number(e.target.value))}
                className="w-20 rounded border border-zinc-300 dark:border-zinc-700 bg-transparent p-1 text-sm"
              />
            </label>
          </div>
        </details>
      </header>

      <MetricsBar metrics={metrics} />

      <main className="flex-1 grid grid-cols-1 md:grid-cols-2 overflow-hidden">
        {PORTS.map((port) => {
          const other: Port = port === "8080" ? "8081" : "8080";
          return (
            <ChatColumn
              key={port}
              port={port}
              model={models[port]}
              messages={port === "8080" ? history8080 : history8081}
              busy={busy[port]}
              error={errors[port]}
              serverMetrics={metrics?.servers[port] ?? null}
              otherMetrics={metrics?.servers[other] ?? null}
              cpuCount={metrics?.system.cores.total ?? null}
              systemGpu={metrics?.system.gpu?.utilization ?? null}
            />
          );
        })}
      </main>

      <form
        onSubmit={onSubmit}
        className="border-t border-zinc-200 dark:border-zinc-800 p-3 flex items-end gap-2 bg-white dark:bg-zinc-900"
      >
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              (e.currentTarget.form as HTMLFormElement)?.requestSubmit();
            }
          }}
          rows={2}
          placeholder="メッセージ (⌘/Ctrl + Enter で送信)"
          className="flex-1 resize-none rounded-md border border-zinc-300 dark:border-zinc-700 bg-transparent p-2 text-sm"
        />
        {isStreaming ? (
          <button
            type="button"
            onClick={onStop}
            className="rounded-md bg-red-600 text-white px-4 py-2 text-sm font-medium hover:bg-red-700"
          >
            停止
          </button>
        ) : (
          <button
            type="submit"
            disabled={!input.trim()}
            className="rounded-md bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 px-4 py-2 text-sm font-medium disabled:opacity-40"
          >
            送信
          </button>
        )}
      </form>
    </div>
  );
}

function ChatColumn({
  port,
  model,
  messages,
  busy,
  error,
  serverMetrics,
  otherMetrics,
  cpuCount,
  systemGpu,
}: {
  port: Port;
  model: string | null;
  messages: Msg[];
  busy: boolean;
  error: string | null;
  serverMetrics: ServerMetrics | null;
  otherMetrics: ServerMetrics | null;
  cpuCount: number | null;
  systemGpu: number | null;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [messages]);

  return (
    <section className="flex flex-col min-h-0 border-zinc-200 dark:border-zinc-800 md:[&:not(:last-child)]:border-r">
      <div className="px-4 py-2 border-b border-zinc-200 dark:border-zinc-800 bg-white/50 dark:bg-zinc-900/50 flex flex-col gap-1.5">
        <div className="flex items-center gap-2 text-xs">
          <span className="font-mono text-sm font-semibold">:{port}</span>
          <span
            className="font-mono text-xs text-zinc-500 dark:text-zinc-400 truncate"
            title={model ?? ""}
          >
            {model ?? "—"}
          </span>
          {busy && (
            <span className="text-xs text-zinc-500 animate-pulse">
              生成中…
            </span>
          )}
          <span className="ml-auto font-mono text-[11px] text-zinc-500">
            PID {serverMetrics?.pid ?? "—"}
          </span>
        </div>
        <ServerStats
          server={serverMetrics}
          other={otherMetrics}
          cpuCount={cpuCount}
          systemGpu={systemGpu}
        />
      </div>
      <div ref={scrollRef} className="flex-1 overflow-y-auto p-4 space-y-3">
        {messages.length === 0 && (
          <p className="text-sm text-zinc-400">まだメッセージはありません。</p>
        )}
        {messages.map((m, i) => (
          <Bubble key={i} msg={m} streaming={busy && i === messages.length - 1} />
        ))}
        {error && (
          <div className="rounded-md border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/50 p-2 text-xs text-red-700 dark:text-red-300 font-mono whitespace-pre-wrap">
            {error}
          </div>
        )}
      </div>
      <ColumnFooter messages={messages} busy={busy} metrics={serverMetrics} />
    </section>
  );
}

function ColumnFooter({
  messages,
  busy,
  metrics,
}: {
  messages: Msg[];
  busy: boolean;
  metrics: ServerMetrics | null;
}) {
  const chars = messages.reduce((n, m) => n + m.content.length, 0);
  const estTokens = Math.ceil(chars / 2);
  const nCtx = metrics?.nCtx ?? null;
  const ctxPct = nCtx ? (estTokens / nCtx) * 100 : null;
  const tps = metrics?.predictedTokensPerSec ?? null;
  const total = metrics?.tokensPredictedTotal ?? null;
  const processing = metrics?.isProcessing ?? false;

  return (
    <div className="border-t border-zinc-200 dark:border-zinc-800 bg-white/50 dark:bg-zinc-900/50 px-4 py-1.5 text-[11px] font-mono text-zinc-500 dark:text-zinc-400 flex items-center gap-3 flex-wrap">
      <span>
        推定ctx{" "}
        <span className="text-zinc-700 dark:text-zinc-200">
          {fmt(estTokens)}
        </span>
        {" / "}
        {nCtx ? fmt(nCtx) : "—"}
        {ctxPct != null && (
          <span className="ml-1 text-zinc-500">({ctxPct.toFixed(2)}%)</span>
        )}
      </span>
      <span className="text-zinc-300 dark:text-zinc-700">·</span>
      <span
        className={
          busy || processing ? "text-emerald-600 dark:text-emerald-400 animate-pulse" : ""
        }
      >
        {tps != null ? `${tps.toFixed(1)} t/s` : "— t/s"}
      </span>
      <span className="text-zinc-300 dark:text-zinc-700">·</span>
      <span>累計 {total != null ? fmt(total) : "—"} tok</span>
    </div>
  );
}

function MetricsBar({ metrics }: { metrics: MetricsResponse | null }) {
  const sys = metrics?.system ?? null;
  return (
    <div className="border-b border-zinc-200 dark:border-zinc-800 bg-white/60 dark:bg-zinc-900/60 px-4 py-2 grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-x-6 gap-y-2 text-xs">
      <CpuWidget cpu={sys?.cpu ?? null} cores={sys?.cores ?? null} />
      <MemoryWidget memory={sys?.memory ?? null} />
      <GpuWidget gpu={sys?.gpu ?? null} />
      <SwapLoadWidget swap={sys?.swap ?? null} loadAvg={sys?.loadAvg ?? null} />
    </div>
  );
}

function WidgetHeader({ title, right }: { title: string; right?: string }) {
  return (
    <div className="flex items-baseline justify-between">
      <span className="font-semibold text-zinc-700 dark:text-zinc-200">
        {title}
      </span>
      {right && (
        <span className="font-mono text-[11px] text-zinc-500 tabular-nums">
          {right}
        </span>
      )}
    </div>
  );
}

type Segment = { value: number; className: string; label?: string };

function StackedBar({ segments, total }: { segments: Segment[]; total: number }) {
  const safeTotal = total > 0 ? total : 1;
  return (
    <div className="flex h-2 rounded bg-zinc-200 dark:bg-zinc-800 overflow-hidden">
      {segments.map((s, i) => (
        <div
          key={i}
          className={`${s.className} h-full transition-[width] duration-500`}
          style={{ width: `${(Math.max(0, s.value) / safeTotal) * 100}%` }}
          title={s.label}
        />
      ))}
    </div>
  );
}

function Legend({ items }: { items: { className: string; label: string }[] }) {
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] font-mono text-zinc-500 dark:text-zinc-400 tabular-nums">
      {items.map((it, i) => (
        <span key={i} className="flex items-center gap-1">
          <span className={`inline-block w-2 h-2 rounded-sm ${it.className}`} />
          {it.label}
        </span>
      ))}
    </div>
  );
}

function CpuWidget({
  cpu,
  cores,
}: {
  cpu: SystemMetrics["cpu"];
  cores: SystemMetrics["cores"] | null;
}) {
  const used = cpu ? cpu.user + cpu.sys : 0;
  const coresLabel = cores
    ? cores.perf != null && cores.eff != null
      ? `${cores.perf}P + ${cores.eff}E`
      : `${cores.total}c`
    : "—";
  return (
    <div className="flex flex-col gap-1.5">
      <WidgetHeader
        title="CPU"
        right={cpu ? `${used.toFixed(0)}% · ${coresLabel}` : coresLabel}
      />
      <StackedBar
        total={100}
        segments={
          cpu
            ? [
                { value: cpu.user, className: "bg-emerald-500", label: "user" },
                { value: cpu.sys, className: "bg-amber-500", label: "sys" },
              ]
            : []
        }
      />
      <Legend
        items={[
          {
            className: "bg-emerald-500",
            label: `user ${cpu ? cpu.user.toFixed(1) : "—"}%`,
          },
          {
            className: "bg-amber-500",
            label: `sys ${cpu ? cpu.sys.toFixed(1) : "—"}%`,
          },
          {
            className: "bg-zinc-300 dark:bg-zinc-700",
            label: `idle ${cpu ? cpu.idle.toFixed(1) : "—"}%`,
          },
        ]}
      />
    </div>
  );
}

function MemoryWidget({ memory }: { memory: SystemMetrics["memory"] }) {
  const usedPct = memory ? (memory.used / memory.total) * 100 : null;
  return (
    <div className="flex flex-col gap-1.5">
      <WidgetHeader
        title="Memory"
        right={
          memory
            ? `${formatGB(memory.used)} / ${formatGB(memory.total)} (${usedPct?.toFixed(0)}%)`
            : "—"
        }
      />
      <StackedBar
        total={memory?.total ?? 1}
        segments={
          memory
            ? [
                { value: memory.wired, className: "bg-blue-500", label: "wired" },
                { value: memory.active, className: "bg-emerald-500", label: "active" },
                { value: memory.compressed, className: "bg-purple-500", label: "compressed" },
                { value: memory.cached, className: "bg-zinc-400 dark:bg-zinc-500", label: "cached" },
              ]
            : []
        }
      />
      <Legend
        items={[
          {
            className: "bg-blue-500",
            label: `wired ${memory ? formatGB(memory.wired) : "—"}`,
          },
          {
            className: "bg-emerald-500",
            label: `active ${memory ? formatGB(memory.active) : "—"}`,
          },
          {
            className: "bg-purple-500",
            label: `comp ${memory ? formatGB(memory.compressed) : "—"}`,
          },
          {
            className: "bg-zinc-400 dark:bg-zinc-500",
            label: `cached ${memory ? formatGB(memory.cached) : "—"}`,
          },
        ]}
      />
    </div>
  );
}

function GpuWidget({ gpu }: { gpu: SystemMetrics["gpu"] }) {
  return (
    <div className="flex flex-col gap-1.5">
      <WidgetHeader
        title="GPU"
        right={gpu ? `${gpu.utilization}%` : "—"}
      />
      <StackedBar
        total={100}
        segments={
          gpu
            ? [{ value: gpu.utilization, className: "bg-pink-500", label: "GPU" }]
            : []
        }
      />
      <Legend
        items={[
          {
            className: "bg-pink-500",
            label: `tiler ${gpu?.tiler ?? "—"}%`,
          },
          {
            className: "bg-pink-300 dark:bg-pink-800",
            label: `renderer ${gpu?.renderer ?? "—"}%`,
          },
          {
            className: "bg-zinc-300 dark:bg-zinc-700",
            label:
              gpu?.memoryBytes != null
                ? `mem ${formatGB(gpu.memoryBytes)}`
                : "mem —",
          },
        ]}
      />
    </div>
  );
}

function SwapLoadWidget({
  swap,
  loadAvg,
}: {
  swap: SystemMetrics["swap"];
  loadAvg: SystemMetrics["loadAvg"] | null;
}) {
  const swapPct =
    swap && swap.totalMB > 0 ? (swap.usedMB / swap.totalMB) * 100 : 0;
  const swapHas = swap && swap.totalMB > 0;
  return (
    <div className="flex flex-col gap-1.5">
      <WidgetHeader
        title="Swap & Load"
        right={
          swap
            ? swap.totalMB > 0
              ? `${swap.usedMB.toFixed(0)} / ${swap.totalMB.toFixed(0)} MB`
              : "off"
            : "—"
        }
      />
      <StackedBar
        total={100}
        segments={
          swapHas
            ? [{ value: swapPct, className: "bg-orange-500", label: "swap" }]
            : []
        }
      />
      <Legend
        items={[
          {
            className: "bg-zinc-400 dark:bg-zinc-500",
            label: `1m ${loadAvg ? loadAvg[0].toFixed(2) : "—"}`,
          },
          {
            className: "bg-zinc-400 dark:bg-zinc-500",
            label: `5m ${loadAvg ? loadAvg[1].toFixed(2) : "—"}`,
          },
          {
            className: "bg-zinc-400 dark:bg-zinc-500",
            label: `15m ${loadAvg ? loadAvg[2].toFixed(2) : "—"}`,
          },
        ]}
      />
    </div>
  );
}

function ServerStats({
  server,
  other,
  cpuCount,
  systemGpu,
}: {
  server: ServerMetrics | null;
  other: ServerMetrics | null;
  cpuCount: number | null;
  systemGpu: number | null;
}) {
  const cpu = server?.cpu ?? null;
  const rssGb = server?.rssKb != null ? server.rssKb / (1024 * 1024) : null;
  const cpuMax = cpuCount ? cpuCount * 100 : null;
  const processing = server?.isProcessing ?? false;
  const otherProcessing = other?.isProcessing ?? false;
  const showGpu = processing && systemGpu != null;

  let gpuShare: number | null = null;
  let approx = false;
  if (showGpu) {
    if (otherProcessing) {
      const own = server?.predictedTokensPerSec ?? 0;
      const oth = other?.predictedTokensPerSec ?? 0;
      const totalTps = own + oth;
      gpuShare = totalTps > 0 ? systemGpu * (own / totalTps) : systemGpu / 2;
      approx = true;
    } else {
      gpuShare = systemGpu;
    }
  }
  const gpuLabel =
    gpuShare != null
      ? `${approx ? "~" : ""}${gpuShare.toFixed(0)}%`
      : "—";

  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-0.5 font-mono text-[11px] text-zinc-600 dark:text-zinc-300 tabular-nums">
      <span>
        <span className="text-zinc-500">CPU</span>{" "}
        <span className="text-zinc-800 dark:text-zinc-100">
          {cpu != null ? `${cpu.toFixed(0)}%` : "—"}
        </span>
        {cpuMax != null && (
          <span className="text-zinc-400"> / {cpuMax}%</span>
        )}
      </span>
      <span title="RSS = 物理メモリ常駐量。モデル重み (mmap) と事前確保された KV cache が大半を占めるので生成しても増減しません。">
        <span className="text-zinc-500">RSS</span>{" "}
        <span className="text-zinc-800 dark:text-zinc-100">
          {rssGb != null ? `${rssGb.toFixed(2)} GB` : "—"}
        </span>
      </span>
      <span
        title={
          approx
            ? "両 llama-server が同時生成中のため、システム全体の GPU 使用率を直近の生成速度 (t/s) 比で按分した近似値です。macOS は per-process GPU 取得 API を提供していないので、これが現実的な目安。"
            : "生成中のサーバにシステム全体の GPU 使用率を割り当てています（macOS では per-process GPU を直接取得できないため）。"
        }
        className={showGpu ? "text-pink-600 dark:text-pink-400" : ""}
      >
        <span className="text-zinc-500">GPU</span>{" "}
        <span
          className={`${
            showGpu
              ? "text-pink-700 dark:text-pink-300 font-semibold"
              : "text-zinc-400"
          } ${processing ? "animate-pulse" : ""}`}
        >
          {gpuLabel}
        </span>
      </span>
    </div>
  );
}

function fmt(n: number): string {
  return n.toLocaleString("en-US");
}

function formatGB(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

function splitThinking(raw: string): { thinking: string; answer: string; thinkingOpen: boolean } {
  let thinking = "";
  let answer = "";
  let thinkingOpen = false;
  let i = 0;
  while (i < raw.length) {
    const start = raw.indexOf("<think>", i);
    if (start === -1) {
      answer += raw.slice(i);
      break;
    }
    answer += raw.slice(i, start);
    const end = raw.indexOf("</think>", start + 7);
    if (end === -1) {
      thinking += raw.slice(start + 7);
      thinkingOpen = true;
      break;
    }
    if (thinking.length > 0) thinking += "\n";
    thinking += raw.slice(start + 7, end);
    i = end + 8;
  }
  return { thinking: thinking.trim(), answer: answer.trim(), thinkingOpen };
}

function Bubble({ msg, streaming }: { msg: Msg; streaming: boolean }) {
  const isUser = msg.role === "user";
  if (isUser) {
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] rounded-lg px-3 py-2 text-sm whitespace-pre-wrap bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900">
          {msg.content}
        </div>
      </div>
    );
  }

  const { thinking, answer, thinkingOpen } = splitThinking(msg.content);
  const empty = !thinking && !answer;
  return (
    <div className="flex justify-start">
      <div className="max-w-[85%] rounded-lg px-3 py-2 text-sm bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-2">
        {thinking && (
          <details open={thinkingOpen} className="text-xs">
            <summary className="cursor-pointer select-none text-zinc-500 dark:text-zinc-400">
              {thinkingOpen ? "Thinking…" : "Thinking"}
            </summary>
            <div className="mt-1 pl-2 border-l-2 border-zinc-300 dark:border-zinc-700 text-zinc-500 dark:text-zinc-400 whitespace-pre-wrap italic">
              {thinking}
            </div>
          </details>
        )}
        {answer && (
          <div className="markdown">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{answer}</ReactMarkdown>
          </div>
        )}
        {empty && streaming && (
          <span className="inline-block w-2 h-4 bg-zinc-400 animate-pulse" />
        )}
      </div>
    </div>
  );
}
