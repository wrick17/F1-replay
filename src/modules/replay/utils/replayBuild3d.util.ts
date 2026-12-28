/** A long build that hands control back at every `yield`; a yielded number is its progress, 0 to 1. */
export type ReplayBuild3D<T> = Generator<number | undefined, T, void>;

/** What a build function makes. */
export type ReplayBuilt3D<F extends (...args: never[]) => Generator> =
  ReturnType<F> extends Generator<unknown, infer T> ? T : never;

/** Run a build to its end at once, for scripts and tests. */
export const finishReplayBuild3D = <T>(build: ReplayBuild3D<T>) => {
  let step = build.next();
  while (!step.done) step = build.next();
  return step.value;
};

const nextTask = () => {
  const { scheduler } = globalThis as { scheduler?: { yield?: () => Promise<void> } };
  return scheduler?.yield?.() ?? new Promise<void>((resolve) => setTimeout(resolve, 0));
};

/** Run a build in short slices so that the page keeps drawing and answering in between. */
export const runReplayBuild3D = async <T>(
  build: ReplayBuild3D<T>,
  {
    signal,
    onProgress,
    budgetMs = 8,
  }: { signal?: AbortSignal; onProgress?: (progress: number) => void; budgetMs?: number } = {},
) => {
  try {
    while (true) {
      const until = performance.now() + budgetMs;
      do {
        signal?.throwIfAborted();
        const step = build.next();
        if (step.done) return step.value;
        if (step.value !== undefined) onProgress?.(step.value);
      } while (performance.now() < until);
      await nextTask();
    }
  } finally {
    // Lets a build that was cancelled run its own clean-up.
    build.return(undefined as T);
  }
};
