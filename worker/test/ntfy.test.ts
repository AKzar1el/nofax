import { describe, expect, it, vi } from "vitest";
import { publishNotification } from "../src/ntfy";
import type { Env } from "../src/env";

function env(overrides: Partial<Env> = {}): Env {
  return {
    REQUESTS: {} as DurableObjectNamespace,
    NOFAX_REMOTE_KEY: "remote-key",
    NTFY_TOPIC: "nofax_abcdefghijklmnopqrstuvwxyz123456",
    ...overrides
  };
}

describe("remote ntfy publisher", () => {
  it("publishes one-way notifications to the configured topic", async () => {
    let url = "";
    let init: RequestInit | undefined;
    const fetchImpl = async (input: RequestInfo | URL, requestInit?: RequestInit) => {
      url = String(input);
      init = requestInit;
      return new Response("ok", { status: 200 });
    };

    await publishNotification({
      env: env(),
      title: "Build finished",
      message: "Everything passed",
      fetchImpl: fetchImpl as typeof fetch
    });

    expect(url).toBe("https://ntfy.sh/");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
    expect(JSON.parse(String(init?.body))).toEqual({
      topic: "nofax_abcdefghijklmnopqrstuvwxyz123456",
      title: "Build finished",
      message: "Everything passed",
      priority: 4,
      tags: ["bell"]
    });
  });

  it("reports invalid local notification text without misclassifying it as a network failure", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response("unexpected");
    }) as typeof fetch;

    await expect(publishNotification({
      env: env(), title: "  ", message: "valid message", fetchImpl
    })).rejects.toThrow(/^NOFAX_TITLE_REQUIRED$/);
    await expect(publishNotification({
      env: env(), title: "valid title", message: "  ", fetchImpl
    })).rejects.toThrow(/^NOFAX_MESSAGE_REQUIRED$/);
    expect(calls).toBe(0);
  });

  it("publishes explicit notification urgency without adding response actions", async () => {
    const payloads: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body)));
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    for (const priority of [1, 2, 3, 4, 5]) {
      await publishNotification({
        env: env(), title: "Build", message: "Update", priority, fetchImpl
      });
    }
    expect(payloads.map((payload) => payload.priority)).toEqual([1, 2, 3, 4, 5]);
    expect(payloads.every((payload) => !Object.hasOwn(payload, "actions"))).toBe(true);
    for (const priority of [0, 6, 2.5, "2", null, NaN, Infinity]) {
      await expect(publishNotification({
        env: env(), title: "Build", message: "Update", priority: priority as number, fetchImpl
      })).rejects.toThrow(/^NOFAX_NOTIFICATION_PRIORITY_INVALID$/);
    }
    expect(payloads).toHaveLength(5);
  });

  it("releases a successful ntfy response body without consuming provider content", async () => {
    let canceled = false;
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("private provider receipt"));
      },
      cancel() {
        canceled = true;
      }
    }), { status: 200 });
    await publishNotification({
      env: env(),
      title: "Synthetic",
      message: "One-way notification",
      fetchImpl: (async () => response) as typeof fetch
    });
    expect(canceled).toBe(true);
  });

  it("rejects overdue transport outcomes even before the timeout callback runs", async () => {
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      for (const outcome of [200, 503, "reject"] as const) {
        now = 0;
        let signal: AbortSignal | null | undefined;
        let canceled = false;
        let reads = 0;
        const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
          signal = init?.signal;
          now = 100;
          if (outcome === "reject") throw new Error("private provider details");
          return new Response(new ReadableStream<Uint8Array>({
            pull() { reads += 1; },
            cancel() { canceled = true; }
          }, { highWaterMark: 0 }), { status: outcome });
        }) as typeof fetch;
        await expect(publishNotification({
          env: env(), title: "Synthetic", message: "One-way notification",
          timeoutMs: 100, fetchImpl
        })).rejects.toThrow(/^NOFAX_NTFY_PUBLISH_TIMEOUT$/);
        expect(signal?.aborted).toBe(true);
        if (outcome !== "reject") expect(canceled).toBe(true);
        expect(reads).toBe(0);
      }
    } finally {
      clock.mockRestore();
    }
  });

  it("classifies provider diagnostics completed at the deadline as a timeout", async () => {
    let now = 0;
    let signal: AbortSignal | null | undefined;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
        signal = init?.signal;
        return new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            now = 100;
            controller.enqueue(new TextEncoder().encode('{"code":50301}'));
            controller.close();
          }
        }, { highWaterMark: 0 }), { status: 503 });
      }) as typeof fetch;
      await expect(publishNotification({
        env: env(), title: "Synthetic", message: "One-way notification",
        timeoutMs: 100, fetchImpl
      })).rejects.toThrow(/^NOFAX_NTFY_PUBLISH_TIMEOUT$/);
      expect(signal?.aborted).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it("releases authenticated rejection bodies without leaking provider details", async () => {
    let canceled = false;
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("secret provider diagnostics"));
      },
      cancel() {
        canceled = true;
      }
    }), { status: 401 });
    await expect(publishNotification({
      env: env({ NOFAX_NTFY_TOKEN: "tk_synthetic_worker_ntfy_token_123456" }),
      title: "Synthetic",
      message: "One-way notification",
      fetchImpl: (async () => response) as typeof fetch
    })).rejects.toThrow("NOFAX_NTFY_PUBLISH_401");
    expect(canceled).toBe(true);
  });

  it("renders untrusted terminal and bidi controls visibly in phone notifications", async () => {
    let payload: { title: string; message: string } | undefined;
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      payload = JSON.parse(String(init?.body));
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    await publishNotification({
      env: env(),
      title: "Build\u001b[2J\u202E failed",
      message: "Status: pending\rApproved\u0000\u2066\nNext step",
      fetchImpl
    });

    expect(payload?.title).toContain("\\u001b");
    expect(payload?.title).toContain("\\u202e");
    expect(payload?.message).toContain("\\u000d");
    expect(payload?.message).toContain("\\u0000");
    expect(payload?.message).toContain("\\u2066");
    expect(payload?.message).toContain("\nNext step");
    expect(payload?.title).not.toMatch(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/u);
    expect(payload?.message).not.toMatch(/[\x00-\x08\x0b-\x1f\u202a-\u202e\u2066-\u2069]/u);
  });

  it("renders Unicode line and paragraph separators visibly instead of spoofing notification lines", async () => {
    let payload: { title: string; message: string } | undefined;
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      payload = JSON.parse(String(init?.body));
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    await publishNotification({
      env: env(),
      title: "Pending\u2028Approved",
      message: "Review required\u2029Approved\nStill pending",
      fetchImpl
    });

    expect(payload?.title).toContain("\\u2028");
    expect(payload?.message).toContain("\\u2029");
    expect(payload?.title).not.toContain("\u2028");
    expect(payload?.message).not.toContain("\u2029");
    expect(payload?.message).toContain("\nStill pending");
  });

  it("quotes raw title newlines so they cannot impersonate a notification message", async () => {
    let payload: { title: string; message: string } | undefined;
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      payload = JSON.parse(String(init?.body));
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    await publishNotification({
      env: env(),
      title: "Review pending\nApproved",
      message: "Human approval still required\nNo decision recorded",
      fetchImpl
    });

    expect(payload?.title).toBe("Review pending\\u000aApproved");
    expect(payload?.title).not.toContain("\n");
    expect(payload?.message).toContain("\nNo decision recorded");
  });

  it("escapes hidden format marks without breaking emoji joiners or message line breaks", async () => {
    let payload: { title: string; message: string } | undefined;
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      payload = JSON.parse(String(init?.body));
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    await publishNotification({
      env: env(),
      title: "Pending\u200e\u200f\u061c Approved",
      message: "Review\u200b\u2060\ufeff required\nFamily: 👨‍👩‍👧",
      fetchImpl
    });

    expect(payload?.title).toBe("Pending\\u200e\\u200f\\u061c Approved");
    expect(payload?.message).toBe("Review\\u200b\\u2060\\ufeff required\nFamily: 👨‍👩‍👧");
  });

  it("exposes joiners inside notice words while preserving genuine emoji sequences", async () => {
    let payload: { title: string; message: string } | undefined;
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      payload = JSON.parse(String(init?.body));
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    await publishNotification({
      env: env(),
      title: "Al\u200dlow",
      message: "De\u200cny 👩🏽\u200d💻",
      fetchImpl
    });

    expect(payload?.title).toBe("Al\\u200dlow");
    expect(payload?.message).toBe("De\\u200cny 👩🏽\u200d💻");
  });

  it("makes grapheme joiners and invisible math operators visible in phone notices", async () => {
    let payload: { title: string; message: string } | undefined;
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      payload = JSON.parse(String(init?.body));
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    await publishNotification({
      env: env(),
      title: "Pending\u034f\u2061Approved",
      message: "Review\u2062\u2063\u2064 required\nStill pending",
      fetchImpl
    });

    expect(payload?.title).toBe("Pending\\u034f\\u2061Approved");
    expect(payload?.message).toBe("Review\\u2062\\u2063\\u2064 required\nStill pending");
  });

  it("exposes soft hyphen and Mongolian vowel separator in remote notification text", async () => {
    let payload: { title: string; message: string } | undefined;
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      payload = JSON.parse(String(init?.body));
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    await publishNotification({
      env: env(),
      title: "Approval\u00adneeded",
      message: "Review\u180enow",
      fetchImpl
    });

    expect(payload?.title).toBe("Approval\\u00adneeded");
    expect(payload?.message).toBe("Review\\u180enow");
  });

  it("exposes word-hidden variation selectors while preserving emoji variants", async () => {
    let payload: { title: string; message: string } | undefined;
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      payload = JSON.parse(String(init?.body));
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    await publishNotification({
      env: env(),
      title: "Al\ufe0elow",
      message: "De\ufe0fny ❤️ 1\ufe0f\u20e3",
      fetchImpl
    });
    expect(payload?.title).toBe("Al\\ufe0elow");
    expect(payload?.message).toBe("De\\ufe0fny ❤️ 1\ufe0f\u20e3");
  });

  it("exposes non-emoji BMP variation selectors in words while retaining Han variants", async () => {
    for (let point = 0xfe00; point <= 0xfe0d; point += 1) {
      const selector = String.fromCharCode(point);
      const escaped = `\\u${point.toString(16)}`;
      const label = `De${selector}ny`;
      const hanVariant = `\u3402${selector}`;
      let payload: { title: string; message: string } | undefined;
      const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
        payload = JSON.parse(String(init?.body));
        return new Response("ok", { status: 200 });
      }) as typeof fetch;

      await publishNotification({ env: env(), title: label, message: `${label} ${hanVariant}`, fetchImpl });
      expect(payload?.title).toBe(`De${escaped}ny`);
      expect(payload?.message).toBe(`De${escaped}ny ${hanVariant}`);
    }
  });

  it("exposes blank filler glyphs in phone notices", async () => {
    let payload: { title: string; message: string } | undefined;
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      payload = JSON.parse(String(init?.body));
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    await publishNotification({
      env: env(),
      title: "Al\u3164low",
      message: "De\u2800ny \u115f\u1160\uffa0",
      fetchImpl
    });

    expect(payload?.title).toBe("Al\\u3164low");
    expect(payload?.message).toBe("De\\u2800ny \\u115f\\u1160\\uffa0");
  });

  it("exposes hidden supplementary selectors and tags but preserves meaningful variants", async () => {
    let payload: { title: string; message: string } | undefined;
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      payload = JSON.parse(String(init?.body));
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const registeredFlag = "\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}";
    const unknownFlag = "\u{1f3f4}\u{e0061}\u{e0062}\u{e007f}";
    const ideographicVariant = "\u{4e00}\u{e0100}";

    await publishNotification({
      env: env(),
      title: "Al\u{e0100}low\u{e0001}",
      message: "De\u{e0061}ny\u{e007f}\u206a\ufff9\n" +
        registeredFlag + " " + unknownFlag + " " + ideographicVariant,
      fetchImpl
    });

    expect(payload?.title).toBe("Al\\u{e0100}low\\u{e0001}");
    expect(payload?.message).toBe("De\\u{e0061}ny\\u{e007f}\\u206a\\ufff9\n" +
      registeredFlag + " \u{1f3f4}[tag:ab] " + ideographicVariant);
  });

  it("exposes the remaining default-ignorable code points in remote notices", async () => {
    for (const point of [0x180b, 0x180c, 0x180d, 0x180f, 0xfff0, 0xfff8, 0xe0000, 0xe0002, 0xe0080, 0xe01f0, 0xe0fff]) {
      const hidden = String.fromCodePoint(point);
      const escaped = point <= 0xffff
        ? "\\u" + point.toString(16).padStart(4, "0")
        : "\\u{" + point.toString(16) + "}";
      let payload: { title: string; message: string } | undefined;
      const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
        payload = JSON.parse(String(init?.body));
        return new Response("ok", { status: 200 });
      }) as typeof fetch;

      await publishNotification({
        env: env(),
        title: "A" + hidden + "pproval",
        message: "De" + hidden + "ny\nStill pending",
        fetchImpl
      });

      expect(payload?.title).toBe("A" + escaped + "pproval");
      expect(payload?.message).toBe("De" + escaped + "ny\nStill pending");
    }
  });

  it("bounds notification payloads after expanding unsafe display controls", async () => {
    let payload: { title: string; message: string } | undefined;
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      payload = JSON.parse(String(init?.body));
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    await publishNotification({
      env: env(),
      title: "\u001b".repeat(120),
      message: "\u202e".repeat(2200),
      fetchImpl
    });

    expect(payload?.title.length).toBeLessThanOrEqual(120);
    expect(payload?.message.length).toBeLessThanOrEqual(2200);
    expect(new TextEncoder().encode(payload?.message).byteLength).toBeLessThanOrEqual(4096);
    expect(payload?.message).toContain("\\u202e");
    expect(payload?.message).not.toContain("\u202e");
  });

  it("preserves whole graphemes and visible control escapes at both notification limits", async () => {
    const sent: { title: string; message: string }[] = [];
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const marker = "\u2026[truncated]";
    const joined = "\u{1f469}\u200d\u{1f4bb}";
    const bytePrefix = "\u754c".repeat(1359);
    const tail = "z".repeat(30);

    await publishNotification({
      env: env(), title: "a".repeat(106) + joined + tail,
      message: bytePrefix + joined + tail, fetchImpl
    });
    await publishNotification({
      env: env(), title: "a".repeat(107) + "\u202e" + tail,
      message: bytePrefix + "\u202e" + tail, fetchImpl
    });

    expect(sent[0]).toEqual(expect.objectContaining({
      title: "a".repeat(106) + marker, message: bytePrefix + marker
    }));
    expect(sent[1]).toEqual(expect.objectContaining({
      title: "a".repeat(107) + marker, message: bytePrefix + marker
    }));
    for (const { title, message } of sent) {
      expect(title.length).toBeLessThanOrEqual(120);
      expect(new TextEncoder().encode(message).byteLength).toBeLessThanOrEqual(4096);
    }
  });

  it("adds a configured Worker ntfy bearer token only to the HTTPS publishing request", async () => {
    const secret = "tk_synthetic_worker_ntfy_token_123456";
    let url = "";
    let init: RequestInit | undefined;
    const fetchImpl = (async (input: RequestInfo | URL, requestInit?: RequestInit) => {
      url = String(input);
      init = requestInit;
      return new Response("ok");
    }) as typeof fetch;

    await publishNotification({
      env: env({ NOFAX_NTFY_TOKEN: secret, NTFY_SERVER: "https://ntfy.example" }),
      title: "Synthetic",
      message: "One-way notification",
      fetchImpl
    });
    expect(url).toBe("https://ntfy.example/");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${secret}`);
    expect(init?.redirect).toBe("error");
    expect(String(init?.body)).not.toContain(secret);
  });

  it("rejects invalid configured ntfy bearer tokens before any outbound request", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response("unexpected");
    }) as typeof fetch;
    for (const secret of ["", "short", "secret with spaces", "bad\nheader", "x".repeat(1025)]) {
      await expect(publishNotification({
        env: env({ NOFAX_NTFY_TOKEN: secret }),
        title: "Synthetic",
        message: "No send",
        fetchImpl
      })).rejects.toThrow("NOFAX_NTFY_AUTH_TOKEN_INVALID");
    }
    expect(calls).toBe(0);
  });

  it("does not echo a bearer secret from a transport error or provider response", async () => {
    const secret = "tk_synthetic_worker_ntfy_token_123456";
    const config = env({ NOFAX_NTFY_TOKEN: secret });
    const attempt = (fetchImpl: typeof fetch) =>
      publishNotification({ env: config, title: "Synthetic", message: "No approval", fetchImpl });
    await expect(attempt((async () => {
      throw new Error(`transport exposed ${secret}`);
    }) as typeof fetch)).rejects.toThrow(/^NOFAX_NTFY_PUBLISH_NETWORK$/);
    await expect(attempt((async () => new Response(JSON.stringify({
      code: 40101,
      error: `invalid token ${secret}`
    }), { status: 401 })) as typeof fetch)).rejects.toThrow(/^NOFAX_NTFY_PUBLISH_401$/);
  });

  it("does not echo the topic capability or notification content in untrusted diagnostics", async () => {
    const topic = "nofax_abcdefghijklmnopqrstuvwxyz123456";
    const title = "Sensitive action requested";
    const message = "Synthetic private approval context";
    const attempt = async (fetchImpl: typeof fetch) => {
      try {
        await publishNotification({ env: env({ NTFY_TOPIC: topic }), title, message, fetchImpl });
        throw new Error("expected a failed publication");
      } catch (error) {
        const diagnostic = (error as Error).message;
        expect(diagnostic).toMatch(/^NOFAX_NTFY_PUBLISH_/);
        for (const secret of [topic, title, message]) expect(diagnostic).not.toContain(secret);
        return diagnostic;
      }
    };

    const providerError = async () => new Response(JSON.stringify({
      code: 42901,
      error: `provider echoed ${topic} and ${title}`
    }), { status: 429, headers: { "retry-after": "12" } });
    expect(await attempt(providerError as typeof fetch))
      .toBe("NOFAX_NTFY_PUBLISH_429: code=42901 retry_after=12");

    const topicAsCode = async () => new Response(JSON.stringify({
      code: topic,
      error: message
    }), { status: 503 });
    expect(await attempt(topicAsCode as typeof fetch)).toBe("NOFAX_NTFY_PUBLISH_503");

    const topicAsRetryAfter = async () => new Response("opaque", {
      status: 429,
      headers: { "retry-after": `12; token=${topic}` }
    });
    expect(await attempt(topicAsRetryAfter as typeof fetch)).toBe("NOFAX_NTFY_PUBLISH_429");

    const transportError = async () => { throw new Error(`transport echoed ${topic} and ${message}`); };
    expect(await attempt(transportError as typeof fetch)).toBe("NOFAX_NTFY_PUBLISH_NETWORK");
  });

  it("rejects a redirect rather than forwarding notification contents", async () => {
    let forwarded = false;
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.redirect === "error") throw new TypeError("synthetic redirect rejected");
      forwarded = true;
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    await expect(publishNotification({
      env: env(),
      title: "Sensitive approval alert",
      message: "Synthetic action context",
      fetchImpl
    })).rejects.toThrow("NOFAX_NTFY_PUBLISH_NETWORK");
    expect(forwarded).toBe(false);
  });

  it("keeps multibyte messages inline within the ntfy 4096-byte limit", async () => {
    const sent: string[] = [];
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)).message as string);
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    const cjk = "界".repeat(2200);
    const emoji = "🚀".repeat(1100);
    const short = "Ready 🚀";
    for (const message of [cjk, emoji, short]) {
      await publishNotification({ env: env(), title: "Alert", message, fetchImpl });
    }

    const encoder = new TextEncoder();
    expect(sent).toHaveLength(3);
    for (const message of sent) {
      expect(encoder.encode(message).byteLength).toBeLessThanOrEqual(4096);
      expect(message).not.toContain("�");
    }
    expect(sent[0]).toMatch(/^界+…\[truncated\]$/);
    expect(sent[1]).toMatch(/^🚀+…\[truncated\]$/u);
    expect(sent[2]).toBe(short);
  });

  it("fails closed when the remote topic is not configured", async () => {
    const broken = env({ NTFY_TOPIC: "" });
    await expect(publishNotification({
      env: broken,
      title: "Alert",
      message: "Action required",
      fetchImpl: (async () => new Response("unexpected")) as typeof fetch
    })).rejects.toThrow("NOFAX_NTFY_TOPIC_REQUIRED");
  });

  it("rejects unsafe topic configurations before publishing anything", async () => {
    let fetchCalls = 0;
    const fetchImpl = (async () => {
      fetchCalls += 1;
      return new Response("unexpected");
    }) as typeof fetch;
    const topics = [
      "short",
      "x".repeat(24),
      "x".repeat(65),
      "abcDEF12".repeat(4),
      "nofax/abcdefghijklmnopqrstuvwxyz123456",
      "nofax.abcdefghijklmnopqrstuvwxyz123456",
      "nofax_abcdefghijklmnopqrstuvwxyz123456?x=1"
    ];
    for (const topic of topics) {
      await expect(publishNotification({
        env: env({ NTFY_TOPIC: topic }),
        title: "Alert",
        message: "Synthetic",
        fetchImpl
      })).rejects.toThrow("NOFAX_NTFY_TOPIC_INVALID");
    }
    expect(fetchCalls).toBe(0);
  });

  it("rejects insecure or non-origin ntfy server URLs before publishing", async () => {
    let fetchCalls = 0;
    const fetchImpl = (async () => {
      fetchCalls += 1;
      return new Response("unexpected");
    }) as typeof fetch;
    const servers = [
      "http://ntfy.example",
      "https://user:password@ntfy.example",
      "https://ntfy.example/private/path",
      "https://ntfy.example/?access=private",
      "https://ntfy.example/#fragment",
      "ftp://ntfy.example",
      "https:ntfy.example",
      "https:///ntfy.example",
      "https://@ntfy.example",
      "https://ntfy.example/?",
      "https://ntfy.example/#",
      "https://ntfy.example/.",
      "https://ntfy.example/private/..",
      "https://ntfy.example/%2e",
      "https://ntfy.example\\"
    ];
    for (const server of servers) {
      await expect(publishNotification({
        env: env({ NTFY_SERVER: server }),
        title: "Alert",
        message: "Synthetic only",
        fetchImpl
      })).rejects.toThrow("NOFAX_NTFY_SERVER_INVALID");
    }
    expect(fetchCalls).toBe(0);
  });

  it("rejects hidden control characters in the ntfy server authority", async () => {
    let fetchCalls = 0;
    const fetchImpl = (async () => {
      fetchCalls += 1;
      return new Response("unexpected");
    }) as typeof fetch;
    for (const control of ["\n", "\r", "\t"]) {
      await expect(publishNotification({
        env: env({ NTFY_SERVER: `https://ntfy.example${control}.other.invalid` }),
        title: "Private notification",
        message: "Synthetic approval context",
        fetchImpl
      })).rejects.toThrow("NOFAX_NTFY_SERVER_INVALID");
    }
    expect(fetchCalls).toBe(0);
  });

  it("rejects invisible and percent-encoded server authority characters before publishing", async () => {
    let fetchCalls = 0;
    const fetchImpl = (async () => {
      fetchCalls += 1;
      return new Response("unexpected");
    }) as typeof fetch;
    for (const server of [
      "https://ntfy.s\u00adh", "https://ntfy.s\u200bh",
      "https://ntfy.s\u034fh", "https://ntfy.s\ufeffh",
      "https://ntfy.s%68", "https://ntfy.s%C2%ADh", "https://ntfy.s%E2%80%8Bh"
    ]) {
      await expect(publishNotification({
        env: env({ NTFY_SERVER: server }), title: "Alert", message: "Synthetic", fetchImpl
      })).rejects.toThrow("NOFAX_NTFY_SERVER_INVALID");
    }
    expect(fetchCalls).toBe(0);
  });

  it("normalizes the configured HTTPS ntfy origin", async () => {
    let target = "";
    const fetchImpl = (async (url: RequestInfo | URL) => {
      target = String(url);
      return new Response("ok");
    }) as typeof fetch;
    await publishNotification({
      env: env({ NTFY_SERVER: "https://ntfy.example:443/" }),
      title: "Alert",
      message: "Synthetic only",
      fetchImpl
    });
    expect(target).toBe("https://ntfy.example/");
    for (const server of ["https://b\u00fccher.example:443/", "https://xn--bcher-kva.example/"]) {
      await publishNotification({
        env: env({ NTFY_SERVER: server }), title: "Alert", message: "Synthetic", fetchImpl
      });
      expect(target).toBe("https://xn--bcher-kva.example/");
    }
  });

  it("preserves numeric ntfy rate-limit diagnostics without provider prose", async () => {
    const fetchImpl = async () => new Response(JSON.stringify({
      code: 42901,
      http: 429,
      error: "limit reached: too many requests, please be nice"
    }), {
      status: 429,
      headers: { "retry-after": "12" }
    });

    await expect(publishNotification({
      env: env(),
      title: "Alert",
      message: "Action required",
      fetchImpl: fetchImpl as typeof fetch
    })).rejects.toThrow(
      "NOFAX_NTFY_PUBLISH_429: code=42901 retry_after=12"
    );
  });

  it("omits untrusted provider display controls from diagnostics", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({
      code: "429\u001b[0m",
      error: "limit reached\u001b[2K\u202edeny\u0000"
    }), { status: 429, headers: { "retry-after": "12" } })) as typeof fetch;
    let message = "";
    try {
      await publishNotification({ env: env(), title: "Alert", message: "Synthetic only", fetchImpl });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("NOFAX_NTFY_PUBLISH_429");
    expect(message).toBe("NOFAX_NTFY_PUBLISH_429: retry_after=12");
    expect(message).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u);
  });
});

describe("bounded remote ntfy publication", () => {
  it("rejects fractional and overflowing timers before any publication", async () => {
    let fetchCalls = 0;
    const fetchImpl = (async () => {
      fetchCalls += 1;
      return new Response("ok");
    }) as typeof fetch;

    for (const timeoutMs of [0.5, 12.5, 2_147_483_648, Number.MAX_SAFE_INTEGER]) {
      await expect(publishNotification({
        env: env(),
        title: "Alert",
        message: "No dispatch",
        timeoutMs,
        fetchImpl
      })).rejects.toThrow("NOFAX_NTFY_PUBLISH_TIMEOUT_INVALID");
    }
    expect(fetchCalls).toBe(0);
  });

  it("times out when fetch ignores abort without claiming delivery", async () => {
    const observed: { signal?: AbortSignal } = {};
    const fetchImpl = ((_input: RequestInfo | URL, init?: RequestInit) => {
      observed.signal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    }) as typeof fetch;
    const attempt = publishNotification({
      env: env(),
      title: "Alert",
      message: "Requires attention",
      timeoutMs: 25,
      fetchImpl
    });
    await expect(Promise.race([
      attempt,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("TEST_UNBOUNDED_FETCH")), 160))
    ])).rejects.toThrow("NOFAX_NTFY_PUBLISH_TIMEOUT");
    expect(observed.signal?.aborted).toBe(true);
  });

  it("bounds reading a nonterminating provider error body", async () => {
    let canceled = false;
    const fetchImpl = (async () => new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"error":"partial"'));
        },
        cancel() {
          canceled = true;
        }
      }),
      { status: 503 }
    )) as typeof fetch;
    const attempt = publishNotification({
      env: env(),
      title: "Alert",
      message: "Requires attention",
      timeoutMs: 25,
      fetchImpl
    });
    await expect(Promise.race([
      attempt,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("TEST_UNBOUNDED_BODY")), 160))
    ])).rejects.toThrow("NOFAX_NTFY_PUBLISH_TIMEOUT");
    await Promise.resolve();
    expect(canceled).toBe(true);
  });

  it("does not wait for provider cancellation after an oversized error body", async () => {
    let canceled = false;
    const fetchImpl = (async () => new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(2_049));
        },
        cancel() {
          canceled = true;
          return new Promise<void>(() => {});
        }
      }),
      { status: 503 }
    )) as typeof fetch;
    const attempt = publishNotification({
      env: env(),
      title: "Alert",
      message: "Requires attention",
      timeoutMs: 1_000,
      fetchImpl
    });
    await expect(Promise.race([
      attempt,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("TEST_SLOW_CANCEL")), 300))
    ])).rejects.toThrow("NOFAX_NTFY_PUBLISH_503");
    expect(canceled).toBe(true);
  });
});
