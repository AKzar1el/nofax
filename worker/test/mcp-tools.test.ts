import { describe, expect, it } from "vitest";
import { createRemoteToolHandlers } from "../src/mcp-tools";
import type { Env } from "../src/env";

type Stored = {
  requestId: string;
  kind: "approval" | "choice" | "refinement";
  status: "pending" | "resolved";
  title: string;
  message: string;
  allowed: string[];
  callbackHash: string;
  createdAt: number;
  expiresAt: number;
  decision?: string;
  text?: string;
  resolvedAt?: number;
};

function env(): Env {
  return {
    REQUESTS: {} as DurableObjectNamespace,
    NOFAX_REMOTE_KEY: "remote-key",
    NTFY_TOPIC: "nofax_abcdefghijklmnopqrstuvwxyz123456"
  };
}

function pending(overrides: Partial<Stored> = {}): Stored {
  return {
    requestId: "nfx_abcdefghijklmnopqrstuvwx",
    kind: "approval",
    status: "pending",
    title: "Deploy?",
    message: "Release ready",
    allowed: ["allow", "deny"],
    callbackHash: "a".repeat(64),
    createdAt: 1_000,
    expiresAt: 86_401_000,
    ...overrides
  };
}

describe("remote MCP tool handlers", () => {
  it("exposes one-way notify plus read-only request inspection", () => {
    const handlers = createRemoteToolHandlers(env(), "https://nofax.example", {
      storeImpl: {
        async getRequest() { return null; },
        async listPending() { return []; }
      } as never,
      publishNotificationImpl: async () => {},
      nowImpl: () => 2_000
    });

    expect(Object.keys(handlers).sort()).toEqual(["getRequest", "listPending", "notify"]);
  });

  it("publishes a bounded one-way notification without creating durable request state", async () => {
    let published: { title: string; message: string } | undefined;
    let storeCalls = 0;
    const handlers = createRemoteToolHandlers(env(), "https://nofax.example", {
      storeImpl: {
        async getRequest() { storeCalls += 1; return null; },
        async listPending() { storeCalls += 1; return []; }
      } as never,
      publishNotificationImpl: async ({ title, message }) => {
        published = { title, message };
      },
      nowImpl: () => 2_000
    });

    await expect(handlers.notify({ title: "Priority alert", message: "Action required" }))
      .resolves.toEqual({ status: "sent", publication: "accepted", notificationDelivery: "not_tested", humanApproval: "not_tested", authorization: "none" });
    expect(published).toEqual({ title: "Priority alert", message: "Action required" });
    expect(storeCalls).toBe(0);
  });

  it("returns a safe request projection without callback or prompt material", async () => {
    const request = pending({
      status: "resolved",
      decision: "allow",
      resolvedAt: 2_000
    });
    const handlers = createRemoteToolHandlers(env(), "https://nofax.example", {
      storeImpl: {
        async getRequest() { return request; },
        async listPending() { return []; }
      } as never,
      nowImpl: () => 3_000
    });

    const result = await handlers.getRequest({ requestId: request.requestId });
    expect(result).toEqual({
      status: "ok",
      request: {
        requestId: request.requestId,
        kind: "approval",
        status: "resolved",
        createdAt: new Date(1_000).toISOString(),
        resolvedAt: new Date(2_000).toISOString(),
        decision: "allow"
      }
    });
    expect(JSON.stringify(result)).not.toMatch(/callbackHash|allowed|message|title/);
  });

  it("keeps unexpected publication errors opaque and preserves safe preflight diagnostics", async () => {
    let error = new Error("synthetic private detail");
    let calls = 0;
    const handlers = createRemoteToolHandlers(env(), "https://nofax.example", {
      storeImpl: {
        async getRequest() { throw new Error("unexpected read"); },
        async listPending() { throw new Error("unexpected read"); }
      },
      publishNotificationImpl: async () => { calls += 1; throw error; }
    });
    await expect(handlers.notify({ message: "Synthetic update" })).rejects.toMatchObject({
      message: "NOFAX_NOTIFICATION_PUBLICATION_UNVERIFIED",
      receipt: {
        status: "failed", publication: "unverified", errorCode: "NOFAX_NOTIFICATION_PUBLICATION_UNVERIFIED",
        notificationDelivery: "not_tested", humanApproval: "not_tested", authorization: "none"
      }
    });
    error = new Error("NOFAX_NTFY_TOPIC_INVALID");
    await expect(handlers.notify({ message: "Synthetic update" })).rejects.toThrow(/^NOFAX_NTFY_TOPIC_INVALID$/);
    expect(calls).toBe(2);
  });

  it("forwards valid urgency and rejects invalid input before publishing or inspecting state", async () => {
    const priorities: Array<number | undefined> = [];
    let storeCalls = 0;
    const handlers = createRemoteToolHandlers(env(), "https://nofax.example", {
      storeImpl: {
        async getRequest() { storeCalls += 1; return null; },
        async listPending() { storeCalls += 1; return []; }
      } as never,
      publishNotificationImpl: async ({ priority }) => { priorities.push(priority); }
    });
    for (const priority of [undefined, 1, 2, 3, 4, 5]) {
      await expect(handlers.notify({ message: "Build update", priority }))
        .resolves.toEqual({ status: "sent", publication: "accepted", notificationDelivery: "not_tested", humanApproval: "not_tested", authorization: "none" });
    }
    expect(priorities).toEqual([undefined, 1, 2, 3, 4, 5]);
    for (const priority of [0, 6, 2.5, "2", null, NaN, Infinity]) {
      await expect(handlers.notify({ message: "Build update", priority: priority as number }))
        .rejects.toThrow(/^NOFAX_NOTIFICATION_PRIORITY_INVALID$/);
    }
    expect(priorities).toHaveLength(6);
    expect(storeCalls).toBe(0);
  });

  it("does not report an expired unresolved request as pending", async () => {
    const request = pending({ expiresAt: 2_000 });
    const handlers = createRemoteToolHandlers(env(), "https://nofax.example", {
      storeImpl: {
        async getRequest() { return request; },
        async listPending() { return []; }
      } as never,
      nowImpl: () => 2_001
    });

    await expect(handlers.getRequest({ requestId: request.requestId }))
      .rejects.toThrow("NOFAX_REQUEST_NOT_FOUND");
  });

  it("retains boundary-time pending and resolved historical inspection", async () => {
    const active = pending({ expiresAt: 2_000 });
    const resolved = pending({ status: "resolved", decision: "deny", resolvedAt: 1_500, expiresAt: 1_800 });
    let current = active;
    const handlers = createRemoteToolHandlers(env(), "https://nofax.example", {
      storeImpl: {
        async getRequest() { return current; },
        async listPending() { return []; }
      } as never,
      nowImpl: () => 2_000
    });

    expect((await handlers.getRequest({ requestId: active.requestId })).request.status).toBe("pending");
    current = resolved;
    expect((await handlers.getRequest({ requestId: resolved.requestId })).request.status).toBe("resolved");
  });

  it("lists bounded safe pending projections through read-only store methods", async () => {
    const request = pending();
    let seenLimit: number | undefined;
    let seenNow: number | undefined;
    const handlers = createRemoteToolHandlers(env(), "https://nofax.example", {
      storeImpl: {
        async getRequest() { return request; },
        async listPending(limit?: number, nowMs?: number) {
          seenLimit = limit;
          seenNow = nowMs;
          return [request];
        }
      } as never,
      nowImpl: () => 2_000
    });

    const result = await handlers.listPending({ limit: 10 });
    expect(seenLimit).toBe(10);
    expect(seenNow).toBe(2_000);
    expect(result).toEqual({
      status: "ok",
      requests: [{
        requestId: request.requestId,
        kind: "approval",
        status: "pending",
        createdAt: new Date(1_000).toISOString()
      }]
    });
  });
});
