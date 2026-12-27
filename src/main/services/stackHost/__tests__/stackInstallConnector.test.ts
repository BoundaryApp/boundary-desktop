import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SshStackHostLocation } from "../../../../shared/types/stackHostLocation";
import { reconnectDelayMs } from "../reconnectPolicy";
import type { SshConnection } from "../sshConnection";
import { createStackInstallConnector } from "../stackInstallConnector";
import { StackConnectError } from "../stackConnect";

const location = {
  user: "me",
  host: "box.example.com",
  port: 22,
} as unknown as SshStackHostLocation;
const HOUR = 3_600_000;

const fakeConnection = () =>
  ({ close: vi.fn() }) as unknown as SshConnection & {
    close: ReturnType<typeof vi.fn>;
  };

function setup(connect: (l: SshStackHostLocation) => Promise<SshConnection>) {
  const onAnswer = vi.fn();
  const onChange = vi.fn();
  const log = vi.fn();
  const connector = createStackInstallConnector({
    connect,
    onAnswer,
    onChange,
    log,
  });
  return { connector, onAnswer, onChange, log };
}

describe("stack install connector", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("once: a failure becomes a failed resource after one attempt", async () => {
    const connect = vi
      .fn()
      .mockRejectedValue(
        new StackConnectError("auth_failed", "Sign-in refused."),
      );
    const { connector, onAnswer } = setup(connect);
    connector.begin(location, "once", Date.now() + HOUR);
    expect(connector.resource()).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(connector.resource()).toEqual({
      failed: { reason: "auth_failed", message: "Sign-in refused." },
    });
    expect(onAnswer).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("once: an unclassified error is connect_failed", async () => {
    const { connector } = setup(vi.fn().mockRejectedValue(new Error("boom")));
    connector.begin(location, "once", Date.now() + HOUR);
    await vi.advanceTimersByTimeAsync(0);
    expect(connector.resource()).toEqual({
      failed: { reason: "connect_failed", message: "boom" },
    });
  });

  it("begin does nothing while connecting or once it holds an answer", async () => {
    const connection = fakeConnection();
    const connect = vi.fn().mockResolvedValue(connection);
    const { connector, onAnswer } = setup(connect);
    connector.begin(location, "once", Date.now() + HOUR);
    connector.begin(location, "once", Date.now() + HOUR);
    await vi.advanceTimersByTimeAsync(0);
    connector.begin(location, "once", Date.now() + HOUR);
    await vi.advanceTimersByTimeAsync(0);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(connector.resource()).toEqual({ connection });
  });

  it("backoff: waits before every attempt and counts failures", async () => {
    const connection = fakeConnection();
    const connect = vi
      .fn()
      .mockRejectedValueOnce(new Error("down"))
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValue(connection);
    const { connector, onAnswer, onChange } = setup(connect);
    const start = Date.now();
    connector.begin(location, "backoff", start + HOUR);
    expect(connector.reconnecting()).toEqual({ since: start, attempts: 0 });
    await vi.advanceTimersByTimeAsync(reconnectDelayMs(0) - 1);
    expect(connect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(connector.reconnecting()).toEqual({ since: start, attempts: 1 });
    expect(onChange).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(reconnectDelayMs(1));
    expect(connector.reconnecting()?.attempts).toBe(2);
    expect(onAnswer).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(reconnectDelayMs(2));
    expect(connector.resource()).toEqual({ connection });
    expect(connector.reconnecting()).toBeNull();
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });

  it("backoff: stops on a reason waiting will not fix", async () => {
    const connect = vi
      .fn()
      .mockRejectedValue(
        new StackConnectError("auth_failed", "Sign-in refused."),
      );
    const { connector, onAnswer } = setup(connect);
    connector.begin(location, "backoff", Date.now() + HOUR);
    await vi.advanceTimersByTimeAsync(reconnectDelayMs(0));
    expect(connector.resource()).toEqual({
      failed: { reason: "auth_failed", message: "Sign-in refused." },
    });
    expect(connector.reconnecting()).toBeNull();
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });

  it("backoff: stops at the deadline", async () => {
    const connect = vi.fn().mockRejectedValue(new Error("down"));
    const { connector, onAnswer } = setup(connect);
    connector.begin(location, "backoff", Date.now() + 10_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connector.resource()).toEqual({
      failed: {
        reason: "timed_out",
        message: "Couldn’t reconnect to me@box.example.com within 4 hours.",
      },
    });
    expect(onAnswer).toHaveBeenCalledTimes(1);
    const calls = connect.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(connect.mock.calls.length).toBe(calls);
  });

  it("backoff: a deadline already past still gets one attempt, and it can succeed", async () => {
    const connection = fakeConnection();
    const connect = vi.fn().mockResolvedValue(connection);
    const { connector, onAnswer } = setup(connect);
    connector.begin(location, "backoff", Date.now() - HOUR);
    await vi.advanceTimersByTimeAsync(reconnectDelayMs(0));
    expect(connect).toHaveBeenCalledTimes(1);
    expect(connector.resource()).toEqual({ connection });
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });

  it("backoff: a deadline already past fails after that one attempt", async () => {
    const connect = vi.fn().mockRejectedValue(new Error("down"));
    const { connector } = setup(connect);
    connector.begin(location, "backoff", Date.now() - HOUR);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(connector.resource()).toMatchObject({ failed: { reason: "timed_out" } });
  });

  it("reset during backoff makes no further attempt", async () => {
    const connect = vi.fn().mockRejectedValue(new Error("down"));
    const { connector, onAnswer } = setup(connect);
    connector.begin(location, "backoff", Date.now() + HOUR);
    await vi.advanceTimersByTimeAsync(reconnectDelayMs(0));
    expect(connect).toHaveBeenCalledTimes(1);
    connector.reset();
    expect(connector.reconnecting()).toBeNull();
    expect(connector.resource()).toBeNull();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it("reset closes a connection that arrives late and the one it holds", async () => {
    let finish!: (c: SshConnection) => void;
    const connect = vi.fn(
      () => new Promise<SshConnection>((resolve) => (finish = resolve)),
    );
    const { connector, onAnswer } = setup(connect);
    connector.begin(location, "once", Date.now() + HOUR);
    connector.reset();
    const late = fakeConnection();
    finish(late);
    await vi.advanceTimersByTimeAsync(0);
    expect(late.close).toHaveBeenCalledTimes(1);
    expect(connector.resource()).toBeNull();
    expect(onAnswer).not.toHaveBeenCalled();

    const held = fakeConnection();
    const second = setup(vi.fn().mockResolvedValue(held));
    second.connector.begin(location, "once", Date.now() + HOUR);
    await vi.advanceTimersByTimeAsync(0);
    second.connector.reset();
    expect(held.close).toHaveBeenCalledTimes(1);
    expect(second.connector.resource()).toBeNull();
  });

  describe("reconnect", () => {
    async function held() {
      const first = fakeConnection();
      const connect = vi.fn().mockResolvedValueOnce(first);
      const parts = setup(connect);
      parts.connector.begin(location, "once", Date.now() + HOUR);
      await vi.advanceTimersByTimeAsync(0);
      return { ...parts, first, connect };
    }

    it("closes the old connection and resolves a new one without onAnswer", async () => {
      const { connector, first, connect, onAnswer } = await held();
      const next = fakeConnection();
      connect
        .mockRejectedValueOnce(new Error("down"))
        .mockResolvedValueOnce(next);
      const promise = connector.reconnect(
        new AbortController().signal,
        Date.now() + HOUR,
      );
      expect(first.close).toHaveBeenCalledTimes(1);
      expect(connector.resource()).toBeNull();
      await vi.advanceTimersByTimeAsync(reconnectDelayMs(0));
      expect(connector.reconnecting()?.attempts).toBe(1);
      await vi.advanceTimersByTimeAsync(reconnectDelayMs(1));
      await expect(promise).resolves.toBe(next);
      expect(connector.resource()).toEqual({ connection: next });
      expect(connector.reconnecting()).toBeNull();
      expect(onAnswer).toHaveBeenCalledTimes(1);
    });

    it("makes one attempt after a deadline that has passed", async () => {
      const { connector, connect } = await held();
      const next = fakeConnection();
      connect.mockResolvedValueOnce(next);
      const promise = connector.reconnect(
        new AbortController().signal,
        Date.now() - HOUR,
      );
      await vi.advanceTimersByTimeAsync(reconnectDelayMs(0));
      await expect(promise).resolves.toBe(next);
      expect(connect).toHaveBeenCalledTimes(2);
    });

    it("resolves null at once on reset while an attempt hangs, and closes it if it arrives later", async () => {
      const { connector, connect } = await held();
      const late = fakeConnection();
      let arrive: (c: SshConnection) => void = () => undefined;
      connect.mockImplementationOnce(
        () => new Promise<SshConnection>((resolve) => (arrive = resolve)),
      );
      const promise = connector.reconnect(
        new AbortController().signal,
        Date.now() + HOUR,
      );
      await vi.advanceTimersByTimeAsync(reconnectDelayMs(0));
      expect(connect).toHaveBeenCalledTimes(2);
      connector.reset();
      await expect(promise).resolves.toBeNull();
      arrive(late);
      await vi.advanceTimersByTimeAsync(0);
      expect(late.close).toHaveBeenCalledTimes(1);
    });

    it("resolves null on a stopping reason", async () => {
      const { connector, connect } = await held();
      connect.mockRejectedValue(
        new StackConnectError("host_key_changed", "Key changed."),
      );
      const promise = connector.reconnect(
        new AbortController().signal,
        Date.now() + HOUR,
      );
      await vi.advanceTimersByTimeAsync(reconnectDelayMs(0));
      await expect(promise).resolves.toBeNull();
      expect(connector.reconnecting()).toBeNull();
    });

    it("resolves null at the deadline", async () => {
      const { connector, connect } = await held();
      connect.mockRejectedValue(new Error("down"));
      const promise = connector.reconnect(
        new AbortController().signal,
        Date.now() + 5000,
      );
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(promise).resolves.toBeNull();
    });

    it("resolves null at once on abort and makes no attempt after it", async () => {
      const { connector, connect } = await held();
      const controller = new AbortController();
      const promise = connector.reconnect(controller.signal, Date.now() + HOUR);
      controller.abort();
      await expect(promise).resolves.toBeNull();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(connect).toHaveBeenCalledTimes(1);
      expect(connector.reconnecting()).toBeNull();
    });

    it("reset during reconnect ends it and closes a late connection", async () => {
      const { connector, connect } = await held();
      let finish!: (c: SshConnection) => void;
      connect.mockImplementationOnce(
        () => new Promise<SshConnection>((resolve) => (finish = resolve)),
      );
      const promise = connector.reconnect(
        new AbortController().signal,
        Date.now() + HOUR,
      );
      await vi.advanceTimersByTimeAsync(reconnectDelayMs(0));
      connector.reset();
      const late = fakeConnection();
      finish(late);
      await expect(promise).resolves.toBeNull();
      expect(late.close).toHaveBeenCalledTimes(1);
      expect(connector.resource()).toBeNull();
    });
  });
});
