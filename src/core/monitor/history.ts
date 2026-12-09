/**
 * Command history for the serial monitor's send box: Up/Down walk back and forward like a shell,
 * the line being typed is kept as a draft, and a repeated command moves to the end instead of
 * appearing twice.
 */
export class CommandHistory {
  private items: string[];
  /** Steps back from the newest entry; -1 means the user is on the draft line. */
  private pos = -1;
  private draft = '';

  constructor(items: readonly string[] = [], private readonly max = 100) {
    this.items = items.filter((x) => typeof x === 'string' && x.length > 0).slice(-max);
  }

  push(cmd: string): void {
    this.reset();
    if (!cmd) return;
    const i = this.items.indexOf(cmd);
    if (i >= 0) this.items.splice(i, 1);
    this.items.push(cmd);
    if (this.items.length > this.max) this.items.splice(0, this.items.length - this.max);
  }

  /** The previous (older) command, or null at the oldest. `current` is saved as the draft when leaving it. */
  up(current: string): string | null {
    if (this.pos + 1 >= this.items.length) return null;
    if (this.pos === -1) this.draft = current;
    this.pos++;
    return this.items[this.items.length - 1 - this.pos];
  }

  /** The next (newer) command, the draft after the newest, or null when already on the draft. */
  down(): string | null {
    if (this.pos === -1) return null;
    this.pos--;
    return this.pos === -1 ? this.draft : this.items[this.items.length - 1 - this.pos];
  }

  /** Back to the draft position (call when the user edits the line). */
  reset(): void {
    this.pos = -1;
    this.draft = '';
  }

  list(): readonly string[] {
    return this.items;
  }

  clear(): void {
    this.items = [];
    this.reset();
  }
}

/** A saved one-click command. */
export interface SavedCommand {
  label: string;
  text: string;
}

/** Keeps only well-formed entries, for data read back from storage. */
export function cleanSavedCommands(x: unknown): SavedCommand[] {
  if (!Array.isArray(x)) return [];
  return x
    .filter((c): c is SavedCommand => !!c && typeof c.label === 'string' && typeof c.text === 'string' && c.text.length > 0)
    .map((c) => ({ label: c.label.trim() || c.text, text: c.text }))
    .slice(0, 50);
}
