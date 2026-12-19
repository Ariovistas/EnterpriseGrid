import { Component, computed, input } from '@angular/core';

export interface Pt {
  t: number;
  v: number | null;
  lo?: number | null;
  hi?: number | null;
}

/** Time-series line with an optional min/max band and threshold lines. Gaps stay empty. */
@Component({
  selector: 'eg-line-chart',
  template: `
    <svg [attr.viewBox]="'0 0 ' + W + ' ' + H" class="chart" role="img" [attr.aria-label]="label()">
      @for (g of grid(); track g.y) {
        <line class="grid" [attr.x1]="P" [attr.x2]="W - 8" [attr.y1]="g.y" [attr.y2]="g.y" />
        <text class="axis" [attr.x]="P - 6" [attr.y]="g.y + 4" text-anchor="end">{{ g.label }}</text>
      }
      @for (b of band(); track $index) {
        <path class="band" [attr.d]="b" />
      }
      @for (l of lines(); track $index) {
        <path class="line" [attr.d]="l" />
      }
      @for (th of thresholds(); track th.label) {
        <line [attr.class]="'threshold ' + th.kind" [attr.x1]="P" [attr.x2]="W - 8" [attr.y1]="y(th.value)" [attr.y2]="y(th.value)" />
        <text class="axis th" [attr.x]="W - 10" [attr.y]="y(th.value) - 4" text-anchor="end">{{ th.label }}</text>
      }
      @for (x of ticks(); track x.x) {
        <text class="axis" [attr.x]="x.x" [attr.y]="H - 6" text-anchor="middle">{{ x.label }}</text>
      }
    </svg>
  `,
})
export class LineChart {
  readonly points = input<Pt[]>([]);
  readonly thresholds = input<{ value: number; label: string; kind: 'act' | 'clear' }[]>([]);
  readonly label = input('chart');
  readonly gapMs = input(0);
  readonly zone = input('UTC');
  readonly W = 720;
  readonly H = 240;
  readonly P = 44;

  private range = computed(() => {
    const pts = this.points();
    const vals = pts.flatMap((p) => [p.v, p.lo, p.hi]).filter((v): v is number => v !== null && v !== undefined);
    for (const th of this.thresholds()) vals.push(th.value);
    let lo = vals.length ? Math.min(...vals) : 0;
    let hi = vals.length ? Math.max(...vals) : 1;
    if (hi === lo) (hi += 1), (lo -= 1);
    const pad = (hi - lo) * 0.08;
    const t0 = pts.length ? pts[0].t : 0;
    const t1 = pts.length ? pts[pts.length - 1].t : 1;
    return { lo: lo - pad, hi: hi + pad, t0, t1: t1 === t0 ? t0 + 1 : t1 };
  });
  x(t: number) {
    const r = this.range();
    return this.P + ((t - r.t0) / (r.t1 - r.t0)) * (this.W - this.P - 8);
  }
  y(v: number) {
    const r = this.range();
    return 12 + (1 - (v - r.lo) / (r.hi - r.lo)) * (this.H - 36);
  }
  private segments() {
    const pts = this.points();
    const segs: Pt[][] = [];
    let cur: Pt[] = [];
    pts.forEach((p, i) => {
      const gap = i > 0 && this.gapMs() > 0 && p.t - pts[i - 1].t > this.gapMs();
      if (p.v === null || gap) {
        if (cur.length) segs.push(cur);
        cur = [];
      }
      if (p.v !== null) cur.push(p);
    });
    if (cur.length) segs.push(cur);
    return segs;
  }
  readonly lines = computed(() => this.segments().map((s) => s.map((p, i) => `${i ? 'L' : 'M'}${this.x(p.t).toFixed(1)},${this.y(p.v!).toFixed(1)}`).join('')));
  readonly band = computed(() =>
    this.segments()
      .filter((s) => s.every((p) => p.lo != null && p.hi != null))
      .map((s) => s.map((p, i) => `${i ? 'L' : 'M'}${this.x(p.t).toFixed(1)},${this.y(p.hi!).toFixed(1)}`).join('') + [...s].reverse().map((p) => `L${this.x(p.t).toFixed(1)},${this.y(p.lo!).toFixed(1)}`).join('') + 'Z'),
  );
  readonly grid = computed(() => {
    const r = this.range();
    return [0, 0.25, 0.5, 0.75, 1].map((f) => {
      const v = r.lo + f * (r.hi - r.lo);
      return { y: this.y(v), label: Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(1) };
    });
  });
  readonly ticks = computed(() => {
    const r = this.range();
    const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: this.zone(), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    return [0, 0.2, 0.4, 0.6, 0.8, 1].map((f) => {
      const t = r.t0 + f * (r.t1 - r.t0);
      return { x: this.x(t), label: fmt.format(t) };
    });
  });
}

/** Bars per day (for example on-time compliance) with an optional second line (for example backlog). */
@Component({
  selector: 'eg-bar-chart',
  template: `
    <svg [attr.viewBox]="'0 0 ' + W + ' ' + H" class="chart" role="img" [attr.aria-label]="label()">
      @for (g of [0, 0.5, 1]; track g) {
        <line class="grid" x1="36" [attr.x2]="W - 8" [attr.y1]="y(g)" [attr.y2]="y(g)" />
        <text class="axis" x="30" [attr.y]="y(g) + 4" text-anchor="end">{{ g * 100 }}%</text>
      }
      @for (b of bars(); track b.label) {
        @if (b.v !== null) {
          <rect class="bar" [class.low]="b.v < 0.8" [attr.x]="b.x" [attr.y]="y(b.v)" [attr.width]="b.w" [attr.height]="y(0) - y(b.v)"><title>{{ b.label }}: {{ (b.v * 100).toFixed(0) }}%</title></rect>
        } @else {
          <text class="axis" [attr.x]="b.x + b.w / 2" [attr.y]="y(0) - 4" text-anchor="middle">–</text>
        }
        <text class="axis" [attr.x]="b.x + b.w / 2" [attr.y]="H - 6" text-anchor="middle">{{ b.label.slice(5) }}</text>
      }
      @if (line()) {
        <path class="line second" [attr.d]="line()" />
      }
    </svg>
  `,
})
export class BarChart {
  readonly values = input<{ label: string; v: number | null; second?: number }[]>([]);
  readonly label = input('chart');
  readonly W = 720;
  readonly H = 220;
  y(f: number) {
    return 10 + (1 - f) * (this.H - 34);
  }
  readonly bars = computed(() => {
    const n = Math.max(1, this.values().length);
    const step = (this.W - 44) / n;
    return this.values().map((d, i) => ({ ...d, x: 40 + i * step + step * 0.15, w: step * 0.7 }));
  });
  readonly line = computed(() => {
    const b = this.bars();
    const max = Math.max(1, ...b.map((d) => d.second ?? 0));
    if (!b.some((d) => d.second !== undefined)) return '';
    return b.map((d, i) => `${i ? 'L' : 'M'}${(d.x + d.w / 2).toFixed(1)},${this.y((d.second ?? 0) / max).toFixed(1)}`).join('');
  });
}
