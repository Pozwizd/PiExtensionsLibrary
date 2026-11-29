import { Component, EventEmitter, Input, Output } from '@angular/core';
import { RunView, formatDuration } from './run-model';

@Component({
  selector: 'app-timeline',
  template: `
    <div class="timeline" [attr.aria-label]="label">
      <div class="stats">
        <span>{{ duration }}</span>
        <span>{{ run.turns }} {{ turnsLabel }}</span>
        <span>{{ run.calls }} {{ callsLabel }}</span>
      </div>
      <div class="track">
        @for (segment of run.segments; track segment.id) {
          <button type="button" [class.on]="segment.id === selected" [attr.data-role]="segment.role" [title]="segment.label" (click)="pick.emit(segment.id)"></button>
        } @empty { <i class="empty"></i> }
      </div>
    </div>
  `,
  styles: [`
    .timeline { display:flex; align-items:center; gap:14px; padding:7px 16px; border-bottom:1px solid var(--line); background:#12141a; }
    .stats { display:flex; gap:6px; flex:none; color:var(--muted); font:10px/1 Hack, Consolas, monospace; letter-spacing:.06em; text-transform:uppercase; }
    .stats span { padding:4px 7px; border-radius:999px; background:#1c1f27; }
    .track { display:flex; gap:3px; flex:1; height:7px; }
    button { flex:1; min-width:6px; border:0; border-radius:99px; padding:0; cursor:pointer; background:#3a342c; }
    button[data-role="USER"] { background:#f4efe6; }
    button[data-role="ASSISTANT"] { background:var(--accent); }
    button[data-role="TOOL"] { background:#7dba6a; }
    button[data-role="RESULT"] { background:#4d6d57; }
    button[data-role="CONTEXT"] { background:#c9b89a; }
    button.on { outline:1px solid var(--paper); }
    .empty { flex:1; background:#24262c; }
  `],
})
export class TimelineComponent {
  @Input({ required: true }) run!: RunView;
  @Input() selected = '';
  @Input() ru = false;
  @Output() pick = new EventEmitter<string>();
  get duration() { return formatDuration(this.run.durationMs); }
  get turnsLabel() { return this.ru ? 'ходы' : 'turns'; }
  get callsLabel() { return this.ru ? 'вызовы' : 'calls'; }
  get label() { return this.ru ? 'Хронология запуска' : 'Run timeline'; }
}
