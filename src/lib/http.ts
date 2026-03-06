export class UpstreamTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Upstream request timed out after ${timeoutMs}ms`);
    this.name = "UpstreamTimeoutError";
  }
}

export class UpstreamRequestError extends Error {
  constructor() {
    super("Upstream request failed");
    this.name = "UpstreamRequestError";
  }
}

export async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  input: Parameters<typeof fetch>[0],
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetchImpl(input, {
      ...init,
      signal: controller.signal
    });
  } catch (error) {
    const maybe = error as { name?: string };
    if (maybe.name === "AbortError") {
      throw new UpstreamTimeoutError(timeoutMs);
    }
    throw new UpstreamRequestError();
  } finally {
    clearTimeout(timer);
  }
}
