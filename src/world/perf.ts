// Load-time measurement. CPU sums (parse, decode, …) are real main-thread time;
// fetch time is summed over parallel requests, so it shows waiting, not wall time.
export const perf = {
  sums: new Map<string, { ms: number; n: number; bytes: number }>(),
  phases: [] as [string, number][],
  t0: 0,
  reset() {
    this.sums.clear();
    this.phases = [];
    this.t0 = performance.now();
  },
  add(key: string, ms: number, bytes = 0) {
    const e = this.sums.get(key) ?? { ms: 0, n: 0, bytes: 0 };
    e.ms += ms;
    e.n++;
    e.bytes += bytes;
    this.sums.set(key, e);
  },
  time<T>(key: string, fn: () => T): T {
    const t = performance.now();
    try {
      return fn();
    } finally {
      this.add(key, performance.now() - t);
    }
  },
  phase(name: string) {
    this.phases.push([name, performance.now() - this.t0]);
  },
  report(): string {
    const lines: string[] = [];
    let prev = 0;
    for (const [n, t] of this.phases) {
      lines.push(`${n.padEnd(22)} ${(t - prev).toFixed(0).padStart(6)} ms`);
      prev = t;
    }
    lines.push("—");
    for (const [k, e] of [...this.sums].sort((a, b) => b[1].ms - a[1].ms))
      lines.push(`${k.padEnd(22)} ${e.ms.toFixed(0).padStart(6)} ms  ×${e.n}${e.bytes ? `  ${(e.bytes / 1048576).toFixed(1)} MB` : ""}`);
    return lines.join("\n");
  },
};
