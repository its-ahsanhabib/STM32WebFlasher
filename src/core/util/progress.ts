export interface Progress {
  /** Short phase label: "Erasing", "Programming", "Verifying", "Reading". */
  phase: string;
  done: number;
  total: number;
}
export type ProgressFn = (p: Progress) => void;
