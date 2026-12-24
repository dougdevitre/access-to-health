/**
 * The REST API's safety defaults: which web pages may call it from a browser,
 * how large a request it reads, and how it answers a body that is not JSON.
 */
import * as http from "http";
import type { AddressInfo } from "net";
import {
  MAX_BODY_BYTES,
  corsHeaders,
  isAllowedOrigin,
  server,
} from "../api-server";

describe("isAllowedOrigin", () => {
  test("with no list, pages served from this machine are allowed", () => {
    for (const origin of [
      "http://localhost",
      "http://localhost:5173",
      "https://localhost:8443",
      "http://127.0.0.1:3000",
      "http://[::1]:8080",
    ]) {
      expect(isAllowedOrigin(origin, undefined)).toBe(true);
    }
  });

  test("with no list, every other site is refused", () => {
    for (const origin of [
      "https://example.com",
      "http://localhost.example.com",
      "http://example.com:3000",
      "http://127.0.0.1.example.com",
      "null",
      "",
      undefined,
    ]) {
      expect(isAllowedOrigin(origin, undefined)).toBe(false);
    }
  });

  test("a list allows exactly the origins it names", () => {
    const list = "https://health.example.org, https://partner.example.net/";
    expect(isAllowedOrigin("https://health.example.org", list)).toBe(true);
    expect(isAllowedOrigin("https://partner.example.net", list)).toBe(true);
    expect(isAllowedOrigin("http://health.example.org", list)).toBe(false);
    expect(isAllowedOrigin("https://health.example.org:8443", list)).toBe(false);
    expect(isAllowedOrigin("https://evil.example.org", list)).toBe(false);
    // Once a list is set, localhost is no longer allowed by default.
    expect(isAllowedOrigin("http://localhost:5173", list)).toBe(false);
  });

  test('"*" never means "any site"', () => {
    expect(isAllowedOrigin("https://example.com", "*")).toBe(false);
    expect(isAllowedOrigin("https://example.com", "*, https://a.example")).toBe(false);
    expect(isAllowedOrigin("https://a.example", "*, https://a.example")).toBe(true);
    // A list that holds only "*" falls back to the localhost default.
    expect(isAllowedOrigin("http://localhost:3000", "*")).toBe(true);
  });
});

describe("corsHeaders", () => {
  test("an allowed origin is echoed back, with Vary: Origin", () => {
    expect(corsHeaders("http://localhost:5173", undefined)).toEqual({
      "Access-Control-Allow-Origin": "http://localhost:5173",
      Vary: "Origin",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
  });

  test("no headers for a missing or refused origin", () => {
    expect(corsHeaders(undefined, undefined)).toEqual({});
    expect(corsHeaders("https://example.com", undefined)).toEqual({});
  });

  test('never answers with "*"', () => {
    const all = [
      corsHeaders("https://example.com", "*"),
      corsHeaders("http://localhost:3000", "*"),
      corsHeaders("https://a.example", "https://a.example"),
    ];
    for (const headers of all) {
      expect(headers["Access-Control-Allow-Origin"]).not.toBe("*");
    }
  });
});

describe("the running server", () => {
  let port = 0;
  const savedList = process.env.ALLOWED_ORIGINS;

  beforeAll((done) => {
    delete process.env.ALLOWED_ORIGINS;
    server.listen(0, "127.0.0.1", () => {
      port = (server.address() as AddressInfo).port;
      done();
    });
  });

  afterAll((done) => {
    if (savedList === undefined) delete process.env.ALLOWED_ORIGINS;
    else process.env.ALLOWED_ORIGINS = savedList;
    server.close(() => done());
  });

  function call(
    method: string,
    path: string,
    headers: Record<string, string> = {},
    body?: string
  ): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port, method, path, headers },
        (res) => {
          let text = "";
          res.on("data", (chunk) => (text += chunk));
          res.on("end", () =>
            resolve({ status: res.statusCode || 0, headers: res.headers, text })
          );
        }
      );
      req.on("error", reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  }

  test("the health check answers without CORS headers when no origin is sent", async () => {
    const res = await call("GET", "/api/health");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text).status).toBe("ok");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  test("a page from another site gets no CORS headers", async () => {
    const res = await call("GET", "/api/health", { Origin: "https://example.com" });
    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  test("a page from this machine gets its own origin back", async () => {
    const res = await call("GET", "/api/health", { Origin: "http://localhost:5173" });
    expect(res.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
    expect(res.headers["vary"]).toBe("Origin");
  });

  test("a preflight from another site gets 204 and no CORS headers", async () => {
    const res = await call("OPTIONS", "/api/screen", {
      Origin: "https://example.com",
      "Access-Control-Request-Method": "POST",
    });
    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  test("a preflight from this machine is allowed", async () => {
    const res = await call("OPTIONS", "/api/screen", {
      Origin: "http://127.0.0.1:5173",
      "Access-Control-Request-Method": "POST",
    });
    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe("http://127.0.0.1:5173");
    expect(res.headers["access-control-allow-methods"]).toBe("GET, POST, OPTIONS");
  });

  test("ALLOWED_ORIGINS is read on each request", async () => {
    process.env.ALLOWED_ORIGINS = "https://health.example.org";
    try {
      const allowed = await call("GET", "/api/health", { Origin: "https://health.example.org" });
      expect(allowed.headers["access-control-allow-origin"]).toBe("https://health.example.org");
      const local = await call("GET", "/api/health", { Origin: "http://localhost:5173" });
      expect(local.headers["access-control-allow-origin"]).toBeUndefined();
    } finally {
      delete process.env.ALLOWED_ORIGINS;
    }
  });

  test("the quick screen still scores a normal request", async () => {
    const res = await call(
      "POST",
      "/api/screen",
      { "Content-Type": "application/json" },
      JSON.stringify({ tool: "quick_screen", transportation: true })
    );
    expect(res.status).toBe(200);
    expect(typeof JSON.parse(res.text)).toBe("object");
  });

  test("a body over the limit is refused with 413", async () => {
    const big = JSON.stringify({ tool: "quick_screen", note: "x".repeat(MAX_BODY_BYTES + 1) });
    const res = await call("POST", "/api/screen", { "Content-Type": "application/json" }, big);
    expect(res.status).toBe(413);
    expect(JSON.parse(res.text).error).toMatch(/too large/);
  });

  test("a body that is not JSON is the caller's error (400)", async () => {
    const res = await call("POST", "/api/screen", { "Content-Type": "application/json" }, "{not json");
    expect(res.status).toBe(400);
    expect(JSON.parse(res.text).error).toMatch(/valid JSON/);
  });

  test("an unknown path is still a 404", async () => {
    const res = await call("GET", "/api/nope");
    expect(res.status).toBe(404);
  });
});
