import { createServer, type Server } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_API_PORT,
  DEFAULT_WEB_PORT,
  choosePort,
  portIsFree,
  reservePort,
  waitForPortsFree,
} from "./ports.ts";

/** A fake port table: every port listed is taken. */
const taken =
  (...ports: number[]) =>
  (port: number) =>
    Promise.resolve(!ports.includes(port));

describe("default ports", () => {
  it("puts the web app on 3000 and the API on 3001", () => {
    expect(DEFAULT_WEB_PORT).toBe(3000);
    expect(DEFAULT_API_PORT).toBe(3001);
  });
});

describe("choosePort", () => {
  it("uses the requested port when it is free", async () => {
    expect(await choosePort({ port: 3000, explicit: false }, taken())).toEqual({
      ok: true,
      port: 3000,
      requested: 3000,
      fallback: false,
    });
  });

  it("moves a busy default to the next free port, skipping the API port", async () => {
    expect(
      await choosePort({ port: 3000, explicit: false, avoid: [3001] }, taken(3000, 3002)),
    ).toEqual({ ok: true, port: 3003, requested: 3000, fallback: true });
  });

  it("moves a busy default API port past the web app's port", async () => {
    expect(
      await choosePort({ port: 3001, explicit: false, avoid: [3002] }, taken(3000, 3001)),
    ).toMatchObject({ ok: true, port: 3003, fallback: true });
  });

  it("never probes a reserved port, even when the other service is offline", async () => {
    const tried: number[] = [];
    const free = (port: number) => {
      tried.push(port);
      return Promise.resolve(true);
    };
    const request = { port: 3000, reserved: [3000, 3002], avoid: [3001] };
    expect(await choosePort({ ...request, explicit: true }, free)).toMatchObject({ ok: false });
    expect(await choosePort({ ...request, explicit: false }, free)).toMatchObject({ port: 3003 });
    expect(tried).toEqual([3003]);
  });

  it("never swaps an explicit port for another", async () => {
    expect(await choosePort({ port: 3000, explicit: true }, taken(3000))).toEqual({
      ok: false,
      requested: 3000,
      reason: "in-use",
    });
  });

  it("gives up after a bounded search", async () => {
    const tried: number[] = [];
    const none = (port: number) => {
      tried.push(port);
      return Promise.resolve(false);
    };
    expect(await choosePort({ port: 3000, explicit: false }, none)).toMatchObject({
      ok: false,
      reason: "exhausted",
    });
    expect(tried.length).toBeLessThanOrEqual(51);
  });

  it("stops at the last port number", async () => {
    expect(await choosePort({ port: 65_535, explicit: false }, taken(65_535))).toMatchObject({
      ok: false,
      reason: "exhausted",
    });
  });
});

describe("portIsFree", () => {
  let server: Server | undefined;
  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  it("sees a listening socket", async () => {
    server = createServer();
    const port = await new Promise<number>((resolve) => {
      server?.listen(0, "127.0.0.1", () => {
        const address = server?.address();
        resolve(typeof address === "object" && address ? address.port : 0);
      });
    });
    expect(await portIsFree("127.0.0.1", port)).toBe(false);
    const found = await choosePort({ port, explicit: false }, (p) => portIsFree("127.0.0.1", p));
    expect(found).toMatchObject({ ok: true, fallback: true });
  });

  it("sees an app on the IPv6 wildcard that leaves 127.0.0.1 bindable", async () => {
    server = createServer();
    const port = await new Promise<number>((resolve) => {
      server?.once("error", () => resolve(0));
      server?.listen(0, "::", () => {
        const address = server?.address();
        resolve(typeof address === "object" && address ? address.port : 0);
      });
    });
    if (port === 0) return; // no IPv6 on this machine
    expect(await portIsFree("127.0.0.1", port)).toBe(false);
  });
});

describe("waitForPortsFree", () => {
  it("returns once a busy port is released, and gives up at the deadline", async () => {
    const server = createServer();
    await new Promise<void>((r) => server.listen({ host: "127.0.0.1", port: 0 }, r));
    const port = (server.address() as { port: number }).port;
    expect(await waitForPortsFree("127.0.0.1", [port], 300)).toBe(false);
    setTimeout(() => server.close(), 200);
    expect(await waitForPortsFree("127.0.0.1", [port], 5000)).toBe(true);
  });
});

describe("reservePort", () => {
  it("handles a port taken after preflight and holds the replacement until handoff", async () => {
    const host = "127.0.0.1";
    const other = createServer();
    await new Promise<void>((resolve) => other.listen(0, host, resolve));
    const port = (other.address() as { port: number }).port;
    try {
      expect(await reservePort(host, { port, explicit: true })).toMatchObject({
        ok: false,
        reason: "in-use",
      });
      const web = await reservePort(host, { port, explicit: false, avoid: [port + 1] });
      if (!web.ok) throw new Error("no fallback port");
      try {
        expect(web.port).toBeGreaterThan(port + 1);
        expect(await portIsFree(host, web.port)).toBe(false);
        expect(await reservePort(host, { port: web.port, explicit: true })).toMatchObject({
          ok: false,
        });
      } finally {
        web.release();
      }
      expect(await portIsFree(host, web.port)).toBe(true);
      expect(other.listening).toBe(true);
    } finally {
      other.close();
    }
  });
});
