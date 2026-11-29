import { AfterViewInit, Directive, ElementRef, OnDestroy } from '@angular/core';

@Directive({
  selector: '[appScrollRail]',
})
export class ScrollRailDirective implements AfterViewInit, OnDestroy {
  private scroller?: HTMLElement;
  private readonly thumb = document.createElement('i');
  private observer?: MutationObserver;
  private resize?: ResizeObserver;
  private timer = 0;

  constructor(private readonly host: ElementRef<HTMLElement>) {
    this.thumb.className = 'rail';
    this.thumb.hidden = true;
  }

  ngAfterViewInit() {
    this.host.nativeElement.appendChild(this.thumb);
    this.resize = new ResizeObserver(() => this.layout());
    this.bind();
    this.observer = new MutationObserver(() => this.bind());
    this.observer.observe(this.host.nativeElement, { childList: true, subtree: true });
    this.host.nativeElement.addEventListener('pointerenter', this.reveal);
  }

  ngOnDestroy() {
    this.unbind();
    this.observer?.disconnect();
    this.resize?.disconnect();
    this.host.nativeElement.removeEventListener('pointerenter', this.reveal);
    clearTimeout(this.timer);
    this.thumb.remove();
  }

  private bind() {
    const next = this.host.nativeElement.querySelector('.scroller') as HTMLElement | null;
    if (next === this.scroller) { this.layout(); return; }
    this.unbind();
    this.scroller = next ?? undefined;
    this.scroller?.addEventListener('scroll', this.onScroll, { passive: true });
    if (this.scroller) this.resize?.observe(this.scroller);
    this.layout();
  }

  private unbind() {
    this.scroller?.removeEventListener('scroll', this.onScroll);
    if (this.scroller) this.resize?.unobserve(this.scroller);
  }

  private readonly onScroll = () => {
    this.reveal();
    this.layout();
  };

  private readonly reveal = () => {
    this.layout();
    this.thumb.classList.add('on');
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.thumb.classList.remove('on'), 800);
  };

  private layout() {
    const pane = this.scroller;
    if (!pane) return;
    const overflow = pane.scrollHeight - pane.clientHeight;
    if (overflow <= 1) {
      this.thumb.hidden = true;
      return;
    }
    this.thumb.hidden = false;
    const height = Math.max(28, (pane.clientHeight / pane.scrollHeight) * pane.clientHeight);
    const top = (pane.scrollTop / overflow) * (pane.clientHeight - height);
    this.thumb.style.height = `${height}px`;
    this.thumb.style.transform = `translateY(${top}px)`;
  }
}
