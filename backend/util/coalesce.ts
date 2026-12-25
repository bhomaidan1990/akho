/**
 * Coalescing runner: one in-flight execution at a time per instance
 * (e.g. one config cascade / init promise per workspace).
 *
 * Calls made while a run is in flight do not start a concurrent run;
 * they collapse into a single queued rerun with the latest argument,
 * executed after the current run settles. Every caller gets a promise
 * that resolves with the run that covered its request (the queued rerun
 * for coalesced callers), so no update is dropped and no two runs ever
 * interleave their writes.
 */
export function createCoalescedRunner<Arg, Result>(
  fn: (arg: Arg) => Promise<Result>,
): (arg: Arg) => Promise<Result> {
  let active: Promise<Result> | null = null;
  let queued: {
    arg: Arg;
    resolve: (r: Result) => void;
    reject: (e: unknown) => void;
    promise: Promise<Result>;
  } | null = null;

  const start = (arg: Arg): Promise<Result> => {
    const promise = (async () => fn(arg))();
    active = promise;
    const settle = () => {
      if (active !== promise) {
        return;
      }
      active = null;
      if (queued) {
        const next = queued;
        queued = null;
        start(next.arg).then(next.resolve, next.reject);
      }
    };
    // then(onFulfilled, onRejected) so a failed run still drains the queue
    // and does not produce an unhandled rejection on this branch.
    void promise.then(settle, settle);
    return promise;
  };

  return (arg: Arg): Promise<Result> => {
    if (!active) {
      return start(arg);
    }
    if (queued) {
      queued.arg = arg; // latest wins
      return queued.promise;
    }
    let resolve!: (r: Result) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<Result>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    queued = { arg, resolve, reject, promise };
    return promise;
  };
}
