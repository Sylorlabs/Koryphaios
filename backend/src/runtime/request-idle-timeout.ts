interface RequestTimeoutControl {
  timeout(request: Request, seconds: number): void;
}

// Elysia.handle() receives the original request, but has no listener of its own.
const listeners = new WeakMap<Request, RequestTimeoutControl>();

export function recordRequestTimeoutControl(
  request: Request,
  listener: RequestTimeoutControl,
): void {
  listeners.set(request, listener);
}

export function setRequestIdleTimeout(request: Request, seconds: number): void {
  listeners.get(request)?.timeout(request, seconds);
}
