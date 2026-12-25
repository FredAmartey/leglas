import { ChildProcess } from "node:child_process";

import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, test, vi } from "vitest";

import {
  detectTunnels,
  startTunnel,
  type TunnelDeps,
  type TunnelProviderId,
  type TunnelState,
} from "./tunnel.js";

class FakeChild extends ChildProcess {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn((signal?: NodeJS.Signals | number) => {
    if (this.closeOnSignal) queueMicrotask(() => this.emit("exit", null, signal ?? null));

    return true;
  });

  constructor(private readonly closeOnSignal = true) {
    super();
  }
}

function startTestTunnel(
  provider: TunnelProviderId,
  port: number,
  deps: Pick<TunnelDeps, "probe" | "probeDeadlineMs" | "urlDeadlineMs">,
  closeOnSignal = true,
) {
  const states: TunnelState[] = [];
  const children: FakeChild[] = [];

  const spawn = vi.fn<NonNullable<TunnelDeps["spawn"]>>(() => {
    const child = new FakeChild(closeOnSignal);
    children.push(child);

    return child;
  });

  const tunnel = startTunnel(
    { provider, port, entryPath: "/leglas/s/token", onState: (state) => states.push(state) },
    { spawn, ...deps },
  );

  return { children, spawn, states, tunnel };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("startTunnel", () => {
  test("reads a cloudflared URL from stderr and becomes ready after the probe", async () => {
    const probe = vi.fn(async () => true);

    const { children, spawn, states, tunnel } = startTestTunnel("cloudflared", 4321, { probe });

    children[0]?.stderr.write("| https://example-share.trycloudflare.com |\n");
    await vi.waitFor(() => expect(states.at(-1)?.status).toBe("ready"));

    expect(states).toEqual([
      { status: "starting", provider: "cloudflared" },
      {
        status: "starting",
        provider: "cloudflared",
        url: "https://example-share.trycloudflare.com",
      },
      {
        status: "ready",
        provider: "cloudflared",
        url: "https://example-share.trycloudflare.com",
      },
    ]);
    expect(probe).toHaveBeenCalledWith("https://example-share.trycloudflare.com");
    expect(spawn).toHaveBeenCalledWith(
      "cloudflared",
      ["tunnel", "--url", "http://127.0.0.1:4321", "--no-autoupdate"],
      expect.objectContaining({
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        env: expect.objectContaining({ PATH: expect.any(String) }),
      }),
    );
    await tunnel.stop();
  });

  test("reads ngrok's JSON line and accepts its https fallback", async () => {
    const { children, spawn, states, tunnel } = startTestTunnel("ngrok", 4322, {
      probe: async () => true,
    });

    children[0]?.stdout.write(
      `${JSON.stringify({ msg: "started tunnel", url: "https://share.example.test" })}\n`,
    );
    await vi.waitFor(() => expect(states.at(-1)?.status).toBe("ready"));

    expect(states).toContainEqual({
      status: "starting",
      provider: "ngrok",
      url: "https://share.example.test",
    });
    expect(states.at(-1)).toEqual({
      status: "ready",
      provider: "ngrok",
      url: "https://share.example.test",
    });
    expect(spawn).toHaveBeenCalledWith(
      "ngrok",
      ["http", "4322", "--log", "stdout", "--log-format", "json"],
      expect.any(Object),
    );
    await tunnel.stop();
  });

  test("fails when no URL arrives before the deadline", async () => {
    vi.useFakeTimers();

    const { children, states, tunnel } = startTestTunnel("cloudflared", 4323, {
      probe: async () => false,
      urlDeadlineMs: 10,
    });

    children[0]?.stderr.write("waiting for an edge\n");

    await vi.advanceTimersByTimeAsync(10);
    expect(states.at(-1)).toEqual({
      status: "failed",
      provider: "cloudflared",
      reason: "cloudflared did not report a URL within 10ms (waiting for an edge).",
    });
    await tunnel.stop();
  });

  test("fails when the process exits before reporting a URL", async () => {
    const { children, states, tunnel } = startTestTunnel("ngrok", 4324, {
      probe: async () => false,
    });

    children[0]?.stdout.write("authentication failed\n");
    children[0]?.emit("exit", 1, null);

    expect(states.at(-1)).toEqual({
      status: "failed",
      provider: "ngrok",
      reason: "ngrok exited before the tunnel came up (authentication failed).",
    });
    await tunnel.stop();
  });

  test("says the link is slow past the probe deadline and keeps asking until it answers", async () => {
    vi.useFakeTimers();
    let answering = false;
    const probe = vi.fn(async () => answering);

    const { children, states, tunnel } = startTestTunnel("cloudflared", 4325, {
      probe,
      probeDeadlineMs: 10,
    });

    children[0]?.stderr.write("https://example-share.trycloudflare.com\n");

    await vi.advanceTimersByTimeAsync(10);
    expect(states.at(-1)).toEqual({
      status: "starting",
      provider: "cloudflared",
      url: "https://example-share.trycloudflare.com",
      slow: true,
    });

    const asked = probe.mock.calls.length;
    await vi.advanceTimersByTimeAsync(4000);
    expect(probe.mock.calls.length).toBeGreaterThan(asked);
    answering = true;
    await vi.advanceTimersByTimeAsync(4000);
    expect(states.at(-1)).toEqual({
      status: "ready",
      provider: "cloudflared",
      url: "https://example-share.trycloudflare.com",
    });
    await tunnel.stop();
  });

  test("settle reports the link ready on outside evidence and stops asking", async () => {
    vi.useFakeTimers();
    const probe = vi.fn(async () => false);

    const { children, states, tunnel } = startTestTunnel("cloudflared", 4327, { probe });

    tunnel.settle();
    expect(states.at(-1)?.status).toBe("starting");
    children[0]?.stderr.write("https://example-share.trycloudflare.com\n");
    await vi.advanceTimersByTimeAsync(0);
    tunnel.settle();
    expect(states.at(-1)).toEqual({
      status: "ready",
      provider: "cloudflared",
      url: "https://example-share.trycloudflare.com",
    });
    const asked = probe.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probe.mock.calls.length).toBe(asked);
    await tunnel.stop();
  });

  test("never takes cloudflared's API host for the link", async () => {
    const { children, states, tunnel } = startTestTunnel("cloudflared", 4328, {
      probe: async () => true,
    });

    children[0]?.stderr.write(
      'ERR Post "https://api.trycloudflare.com/tunnel": dial tcp: lookup failed\n',
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(states.at(-1)).toEqual({ status: "starting", provider: "cloudflared" });
    await tunnel.stop();
  });

  test("stop sends SIGTERM, escalates and resolves on its own deadline", async () => {
    vi.useFakeTimers();

    const { children, tunnel } = startTestTunnel(
      "ngrok",
      4326,
      { probe: async () => false },
      false,
    );

    const stopped = tunnel.stop();
    expect(children[0]?.kill).toHaveBeenCalledWith("SIGTERM");
    await vi.advanceTimersByTimeAsync(3000);
    expect(children[0]?.kill).toHaveBeenCalledWith("SIGKILL");
    await vi.advanceTimersByTimeAsync(2000);
    await expect(stopped).resolves.toBeUndefined();
  });
});

describe("detectTunnels", () => {
  test("finds an executable on the augmented PATH and omits a missing provider", async () => {
    const directory = mkdtempSync(join(tmpdir(), "leglas-"));
    const binary = join(directory, "cloudflared");
    writeFileSync(binary, "#!/bin/sh\nexit 0\n");
    chmodSync(binary, 0o755);
    const platform = process.platform;
    Object.defineProperty(process, "platform", { configurable: true, value: "linux" });

    try {
      const providers = await detectTunnels({ PATH: directory, HOME: "" });

      expect(providers).toContain("cloudflared");
      expect(providers).not.toContain("ngrok");
    } finally {
      Object.defineProperty(process, "platform", { configurable: true, value: platform });
    }
  });
});
