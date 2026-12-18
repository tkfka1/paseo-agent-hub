/** Upper bound on how long active HTTP responses may delay shutdown before sockets are force-closed. */
export const SHUTDOWN_GRACE_MS = 2_000;

export interface GracefulCloseTarget {
  close(): Promise<void>;
  server: { closeAllConnections(): void };
}

/**
 * Closes Fastify while bounding how long active HTTP connections can delay shutdown.
 * `server.close()` stops accepting new connections and closes idle keep-alive sockets,
 * but waits for in-flight responses. A half-written, backpressured or client-aborted
 * response can otherwise keep the server open indefinitely. After `graceMs`, all
 * remaining connections are destroyed so shutdown always completes.
 */
export async function closeFastifyWithGrace(target: GracefulCloseTarget, graceMs = SHUTDOWN_GRACE_MS): Promise<void> {
  const closing = target.close();
  const timer = setTimeout(() => {
    target.server.closeAllConnections();
  }, Math.max(0, graceMs));
  try {
    await closing;
  } finally {
    clearTimeout(timer);
  }
}
