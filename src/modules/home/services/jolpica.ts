import type { Jolpica } from "./results";

type SharedRequest = { controller: AbortController; promise: Promise<Jolpica>; users: number };
const inFlight = new Map<string, SharedRequest>();
const failures = new Map<string, number>();
let nextRequest = 0;
const ttl = 5 * 60_000;

function retryAt(key: string) {
  let until = failures.get(key) ?? 0;
  try {
    until = Math.max(until, Number(sessionStorage.getItem(key)) || 0);
  } catch {}
  return until;
}

function backoff(key: string, ms: number) {
  const until = Date.now() + ms;
  try {
    sessionStorage.setItem(key, String(until));
  } catch {
    failures.set(key, until);
  }
}

async function request(path: string, signal?: AbortSignal): Promise<Jolpica> {
  const key = `jolpica:${path}`;
  const failed = `${key}:failed`;
  const limited = "jolpica:limited";
  signal?.throwIfAborted();
  try {
    const cached = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (cached?.expires > Date.now() && cached.data?.MRData) return cached.data;
  } catch {}
  while (true) {
    signal?.throwIfAborted();
    if (retryAt(limited) > Date.now()) throw new Error("Jolpica rate limited (429)");
    if (retryAt(failed) > Date.now()) throw new Error("Jolpica retry pending");
    const delay = nextRequest - Date.now();
    if (delay <= 0 || delay > 1050) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(delay, 1050)));
  }
  nextRequest = Date.now() + 1050;
  try {
    const timeout = AbortSignal.timeout(6500);
    const response = await fetch(
      `https://api.jolpi.ca/ergast/f1/${path}${path.includes("?") ? "" : "/?limit=100"}`,
      { signal: signal ? AbortSignal.any([signal, timeout]) : timeout },
    );
    if (response.status === 429)
      backoff(limited, Math.max(60, Number(response.headers.get("retry-after")) || 0) * 1000);
    if (!response.ok) throw new Error(`Jolpica request failed (${response.status})`);
    const data = (await response.json()) as Jolpica;
    if (!data?.MRData) throw new Error("Invalid Jolpica response");
    try {
      sessionStorage.setItem(key, JSON.stringify({ expires: Date.now() + ttl, data }));
    } catch {}
    return data;
  } catch (error) {
    if (!signal?.aborted) backoff(failed, 60000);
    throw error;
  }
}

function sharedRequest(path: string): SharedRequest {
  const pending = inFlight.get(path);
  if (pending && !pending.controller.signal.aborted) return pending;
  const controller = new AbortController();
  const promise = request(path, controller.signal).finally(() => {
    if (inFlight.get(path)?.promise === promise) inFlight.delete(path);
  });
  const shared = { controller, promise, users: 0 };
  inFlight.set(path, shared);
  return shared;
}

export async function fetchJolpica(path: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const shared = sharedRequest(path);
  shared.users++;
  if (!signal) return shared.promise;
  return new Promise<Jolpica>((resolve, reject) => {
    const cancel = () => {
      if (--shared.users === 0) shared.controller.abort();
      reject(signal.reason);
    };
    signal.addEventListener("abort", cancel, { once: true });
    shared.promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}
