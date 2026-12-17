import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { handleLiveSocket, type LiveSocket } from "../server/routes/live.ts";
import { metrics, resetMetrics } from "../server/metrics.ts";

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  readonly sent: string[] = [];
  gaugeAtCloseRegistration: number | null = null;
  send(data: string): void {
    this.sent.push(data);
  }
  once(event: string | symbol, listener: (...args: any[]) => void): this {
    if (event === "close") this.gaugeAtCloseRegistration = metrics.wsConnections.get();
    return super.once(event, listener);
  }
}

function manager() {
  return Object.assign(new EventEmitter(), {
    hosts: () => [],
    agents: () => [],
    workspaces: () => [],
    watchTimeline: () => () => {},
  });
}

test("WS connection gauge registers close cleanup before incrementing and decrements once", () => {
  resetMetrics();
  const liveManager = manager();
  const socket = new FakeSocket();
  try {
    handleLiveSocket(socket as unknown as LiveSocket, {
      manager: liveManager as never,
      boards: { get: () => ({}) } as never,
      controller: { state: () => ({}) } as never,
    });
    assert.equal(socket.gaugeAtCloseRegistration, 0, "close listener is registered before the gauge increments");
    assert.equal(metrics.wsConnections.get(), 1);
    assert.equal(liveManager.listenerCount("host"), 1);
    assert.ok(socket.sent.some((message) => message.includes('"t":"state"')));
    socket.emit("close");
    assert.equal(metrics.wsConnections.get(), 0);
    assert.equal(liveManager.listenerCount("host"), 0);
    socket.emit("close");
    assert.equal(metrics.wsConnections.get(), 0, "a repeated close cannot decrement the gauge again");
  } finally {
    resetMetrics();
  }
});

test("WS gauge is cleaned up if the initial send throws synchronously", () => {
  resetMetrics();
  const liveManager = manager();
  const socket = new FakeSocket();
  try {
    assert.throws(
      () =>
        handleLiveSocket(socket as unknown as LiveSocket, {
          manager: liveManager as never,
          boards: { get: () => ({}) } as never,
          controller: {
            state: () => {
              throw new Error("boom");
            },
          } as never,
        }),
      /boom/,
    );
    assert.equal(metrics.wsConnections.get(), 0);
    assert.equal(liveManager.listenerCount("host"), 0);
    socket.emit("close");
    assert.equal(metrics.wsConnections.get(), 0);
  } finally {
    resetMetrics();
  }
});
