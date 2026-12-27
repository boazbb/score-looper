import { OpenSheetMusicDisplay } from "opensheetmusicdisplay";
import { sanitizeMusicXml } from "./musicxml";

export interface BarHit {
  index: number;
  el: HTMLDivElement;
}

interface SystemBox {
  top: number;
  bottom: number;
  measures: number[];
}

interface ScrollSurface {
  top: number;
  height: number;
  maxTop: number;
  readTop: (hit: BarHit) => { top: number; bottom: number };
  scrollTo: (top: number) => void;
}

export class ScoreView {
  readonly osmd: OpenSheetMusicDisplay;
  private wrap: HTMLElement;
  private inner: HTMLElement;
  private overlay: HTMLElement;
  private hits: BarHit[] = [];
  private dragStart: number | null = null;
  private lastScrolledSystem: number | null = null;
  private followLockedUntil = 0;
  private programmaticScroll = false;
  private scrollAnimation = 0;
  onBarClick: ((index: number) => void) | null = null;
  onLoopSelect: ((start: number, end: number) => void) | null = null;

  constructor(container: HTMLElement, wrap: HTMLElement, inner: HTMLElement, overlay: HTMLElement) {
    this.wrap = wrap;
    this.inner = inner;
    this.overlay = overlay;
    this.osmd = new OpenSheetMusicDisplay(container, {
      autoResize: true,
      backend: "svg",
      drawTitle: true,
      drawComposer: false,
      drawingParameters: "compacttight",
    });
    window.addEventListener("resize", () => {
      if (this.inner.isConnected) {
        this.lastScrolledSystem = null;
        this.layout();
      }
    });
    this.osmd.OnRender = () => this.layout();
    const markUserScroll = () => {
      this.followLockedUntil = performance.now() + 2200;
      this.cancelScrollAnimation();
    };
    this.wrap.addEventListener("wheel", markUserScroll, { passive: true });
    this.wrap.addEventListener("touchstart", markUserScroll, { passive: true });
    this.wrap.addEventListener(
      "scroll",
      () => {
        if (!this.programmaticScroll) this.followLockedUntil = performance.now() + 2200;
      },
      { passive: true },
    );
    window.addEventListener(
      "scroll",
      () => {
        if (!this.programmaticScroll && !this.wrapCanScroll()) {
          this.followLockedUntil = performance.now() + 2200;
        }
      },
      { passive: true },
    );
  }

  get host(): HTMLElement {
    return this.inner;
  }

  async load(content: string): Promise<void> {
    await this.osmd.load(sanitizeMusicXml(content));
    this.osmd.render();
    this.resetScroll();
    this.layout();
  }

  show(): void {
    this.resetScroll();
    this.layout();
  }

  layout(): void {
    this.overlay.replaceChildren();
    this.hits = [];
    const innerRect = this.inner.getBoundingClientRect();
    const measures = this.osmd.GraphicSheet?.MeasureList ?? [];
    measures.forEach((staffMeasures, index) => {
      const rects = (staffMeasures ?? [])
        .map((measure) => measure?.getSVGGElement()?.getBoundingClientRect())
        .filter((rect): rect is DOMRect => !!rect && rect.width > 0 && rect.height > 0);
      if (!rects.length) return;
      const left = Math.min(...rects.map((rect) => rect.left));
      const top = Math.min(...rects.map((rect) => rect.top));
      const right = Math.max(...rects.map((rect) => rect.right));
      const bottom = Math.max(...rects.map((rect) => rect.bottom));
      const hit = document.createElement("div");
      hit.className = "bar-hit";
      hit.dataset.bar = String(index);
      hit.style.left = `${left - innerRect.left}px`;
      hit.style.top = `${top - innerRect.top}px`;
      hit.style.width = `${Math.max(12, right - left)}px`;
      hit.style.height = `${Math.max(12, bottom - top)}px`;
      hit.style.touchAction = "pan-x pan-y";
      hit.addEventListener("pointerdown", (event) => this.onPointerDown(event, index));
      this.overlay.appendChild(hit);
      this.hits.push({ index, el: hit });
    });
    this.overlay.style.width = `${this.inner.scrollWidth}px`;
    this.overlay.style.height = `${this.inner.scrollHeight}px`;
  }

  setActive(measureIndex: number | null, follow = false): void {
    for (const hit of this.hits) {
      hit.el.classList.toggle("active", hit.index === measureIndex);
    }
    if (follow && measureIndex !== null) {
      this.followMeasure(measureIndex);
    }
    if (measureIndex === null) {
      this.lastScrolledSystem = null;
    }
  }

  private resetScroll(): void {
    this.cancelScrollAnimation();
    this.wrap.scrollTop = 0;
    this.wrap.scrollLeft = 0;
    this.lastScrolledSystem = null;
    this.followLockedUntil = 0;
  }

  private wrapCanScroll(): boolean {
    return this.wrap.scrollHeight > this.wrap.clientHeight + 4;
  }

  private scrollSurface(): ScrollSurface {
    if (this.wrapCanScroll()) {
      const wrapRect = this.wrap.getBoundingClientRect();
      return {
        top: this.wrap.scrollTop,
        height: this.wrap.clientHeight,
        maxTop: Math.max(0, this.wrap.scrollHeight - this.wrap.clientHeight),
        readTop: (hit) => {
          const rect = hit.el.getBoundingClientRect();
          const top = rect.top - wrapRect.top + this.wrap.scrollTop;
          return { top, bottom: top + rect.height };
        },
        scrollTo: (top) => this.animateScroll(this.wrap, top),
      };
    }
    const page = (document.scrollingElement ?? document.documentElement) as HTMLElement;
    return {
      top: page.scrollTop,
      height: window.innerHeight,
      maxTop: Math.max(0, page.scrollHeight - window.innerHeight),
      readTop: (hit) => {
        const rect = hit.el.getBoundingClientRect();
        const top = rect.top + page.scrollTop;
        return { top, bottom: top + rect.height };
      },
      scrollTo: (top) => this.animateScroll(page, top),
    };
  }

  private systems(surface: ScrollSurface): SystemBox[] {
    const systems: SystemBox[] = [];
    for (const hit of this.hits) {
      const box = surface.readTop(hit);
      const current = systems[systems.length - 1];
      if (current && Math.abs(box.top - current.top) < 18) {
        current.bottom = Math.max(current.bottom, box.bottom);
        current.measures.push(hit.index);
      } else {
        systems.push({ top: box.top, bottom: box.bottom, measures: [hit.index] });
      }
    }
    return systems;
  }

  private followMeasure(measureIndex: number): void {
    const surface = this.scrollSurface();
    const systems = this.systems(surface);
    const systemIndex = systems.findIndex((system) => system.measures.includes(measureIndex));
    if (systemIndex < 0) return;
    const system = systems[systemIndex];
    const next = systems[systemIndex + 1];
    const viewTop = surface.top;
    const viewBottom = viewTop + surface.height;
    const currentVisible = system.top >= viewTop - 6 && system.bottom <= viewBottom + 6;
    const nextVisible = !next || next.top < viewBottom - 16;
    const systemChanged = this.lastScrolledSystem !== systemIndex;
    const userHolding = performance.now() < this.followLockedUntil;
    if (this.scrollAnimation && !systemChanged) return;
    if (userHolding && currentVisible && nextVisible) return;
    if (!systemChanged && currentVisible && nextVisible) {
      this.lastScrolledSystem = systemIndex;
      return;
    }

    let targetTop = system.top - surface.height * 0.18;
    if (next && next.bottom - targetTop > surface.height - 16) {
      targetTop = Math.min(system.top - surface.height * 0.1, next.bottom - surface.height + 16);
    }
    targetTop = Math.max(0, Math.min(surface.maxTop, targetTop));
    this.lastScrolledSystem = systemIndex;
    if (Math.abs(viewTop - targetTop) < 10) return;
    surface.scrollTo(targetTop);
  }

  private animateScroll(target: HTMLElement, top: number): void {
    this.cancelScrollAnimation();
    const start = target.scrollTop;
    const delta = top - start;
    if (Math.abs(delta) < 2) return;
    const duration = Math.min(460, Math.max(220, Math.abs(delta) * 0.55));
    const started = performance.now();
    this.programmaticScroll = true;
    const step = (now: number) => {
      const t = Math.min(1, (now - started) / duration);
      const eased = 1 - (1 - t) ** 3;
      target.scrollTop = start + delta * eased;
      if (t < 1) {
        this.scrollAnimation = requestAnimationFrame(step);
        return;
      }
      this.scrollAnimation = 0;
      window.setTimeout(() => {
        this.programmaticScroll = false;
      }, 40);
    };
    this.scrollAnimation = requestAnimationFrame(step);
  }

  private cancelScrollAnimation(): void {
    if (this.scrollAnimation) cancelAnimationFrame(this.scrollAnimation);
    this.scrollAnimation = 0;
    this.programmaticScroll = false;
  }

  setLoop(measureIndices: number[], enabled: boolean): void {
    const set = new Set(measureIndices);
    for (const hit of this.hits) {
      hit.el.classList.toggle("looped", enabled && set.has(hit.index));
    }
  }

  setFlagged(measureIndices: number[]): void {
    const set = new Set(measureIndices);
    for (const hit of this.hits) {
      hit.el.classList.toggle("flagged", set.has(hit.index));
    }
  }

  barCount(): number {
    return this.hits.length;
  }

  private onPointerDown(event: PointerEvent, index: number): void {
    if (event.pointerType === "mouse") event.preventDefault();
    this.dragStart = index;
    const start = index;
    const originX = event.clientX;
    const originY = event.clientY;
    let current = index;
    let scrolling = false;
    const move = (ev: PointerEvent) => {
      if (ev.pointerType !== "mouse" && Math.abs(ev.clientY - originY) > 12 && Math.abs(ev.clientY - originY) > Math.abs(ev.clientX - originX)) {
        scrolling = true;
        this.dragStart = null;
        return;
      }
      const target = document.elementFromPoint(ev.clientX, ev.clientY);
      const bar = target instanceof HTMLElement ? target.dataset.bar : undefined;
      if (bar !== undefined) current = Number(bar);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      if (scrolling || this.dragStart === null) {
        this.dragStart = null;
        return;
      }
      if (current !== start) this.onLoopSelect?.(Math.min(start, current), Math.max(start, current));
      else this.onBarClick?.(start);
      this.dragStart = null;
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  }
}
