/**
 * Tracks dialog request generations and non-cancellable save locks so stale async
 * responses are ignored after close/reopen and Escape cannot interrupt an active save.
 */
export interface DialogAsyncController {
  readonly saving: boolean;
  /** Starts a new async session token, invalidating any earlier in-flight responses. */
  begin(): number;
  /** Returns true only if `token` still matches the active dialog session. */
  isCurrent(token: number): boolean;
  /** Invalidates in-flight preview/load requests (e.g. on close or reopen). */
  invalidate(): void;
  /** Runs a non-cancellable mutation while blocking Escape/close until it settles. */
  runSave<T>(work: () => Promise<T>): Promise<T | undefined>;
}

export function createDialogController(onSavingChange?: (saving: boolean) => void): DialogAsyncController {
  let generation = 0;
  let saving = false;

  return {
    get saving() {
      return saving;
    },
    begin() {
      return ++generation;
    },
    isCurrent(token: number) {
      return token === generation;
    },
    invalidate() {
      generation++;
    },
    async runSave<T>(work: () => Promise<T>): Promise<T | undefined> {
      if (saving) return undefined;
      saving = true;
      onSavingChange?.(true);
      try {
        return await work();
      } finally {
        saving = false;
        onSavingChange?.(false);
      }
    }
  };
}
