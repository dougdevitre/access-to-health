/**
 * Access to Health — REST API Server
 *
 * Lightweight HTTP server exposing the SDOH screening, ROI calculation,
 * and campaign generation tools as REST endpoints.
 *
 * Usage:
 *   npx ts-node tools/api-server.ts [port]
 *   Default port: 3000
 *
 * Safe defaults (change them on purpose, not by accident):
 *   HOST             Address to listen on. Default 127.0.0.1, so only this
 *                    machine can reach the API. Set HOST=0.0.0.0 to host it.
 *   ALLOWED_ORIGINS  Comma-separated list of web origins whose pages may call
 *                    the API from a browser, for example
 *                    "https://health.example.org". When unset, only pages
 *                    served from this machine (localhost) may call it.
 *   Request bodies are limited to 100 KB.
 * The API has no sign-in and no rate limit. Put it behind a gateway that adds
 * both before you host it for the public.
 *
 * Endpoints:
 *   POST /api/screen    — SDOH Quick Screen scoring
 *   POST /api/roi       — ROI calculation
 *   POST /api/campaign  — Campaign plan generation
 *   GET  /api/apha      — APHA topic search
 *   GET  /api/health    — Health check
 */

import * as http from "http";
import { scoreQuickScreen, scoreScreening } from "./sdoh-score";
import { calculateROI, compareInterventions } from "./roi-calculator";
import { generateCampaign } from "./campaign-generator";

const PORT = parseInt(process.argv[2] || "3000");
const HOST = process.env.HOST || "127.0.0.1";

/** Largest request body the API reads, in bytes. */
export const MAX_BODY_BYTES = 100 * 1024;

/** A page served from this machine: http(s)://localhost, 127.0.0.1 or [::1], any port. */
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/;

/**
 * May a web page from this origin call the API from a browser?
 *
 * `allowList` is a comma-separated list of exact origins (scheme, host and
 * port), normally the ALLOWED_ORIGINS environment variable. When it is unset
 * or empty, only pages served from this machine are allowed. "*" is never
 * treated as "any site".
 */
export function isAllowedOrigin(
  origin: string | undefined,
  allowList: string | undefined = process.env.ALLOWED_ORIGINS
): boolean {
  if (!origin) return false;
  const allowed = (allowList || "")
    .split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter((o) => o && o !== "*");
  if (allowed.length === 0) return LOCAL_ORIGIN.test(origin);
  return allowed.includes(origin);
}

/** CORS headers for one request. Empty when the origin is missing or not allowed. */
export function corsHeaders(
  origin: string | undefined,
  allowList: string | undefined = process.env.ALLOWED_ORIGINS
): Record<string, string> {
  if (!isAllowedOrigin(origin, allowList)) return {};
  return {
    "Access-Control-Allow-Origin": origin as string,
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

/** An error that carries the HTTP status to answer with. */
class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function parseBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        // Keep reading so the answer can be sent, but keep nothing.
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (tooLarge) {
        reject(new HttpError(413, "Request body is too large (limit: 100 KB)"));
        return;
      }
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

/** Read the request body as JSON. A body that is not JSON is the caller's error (400). */
async function parseJson(req: http.IncomingMessage): Promise<any> {
  const text = await parseBody(req);
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "Request body must be valid JSON");
  }
}

function json(res: http.ServerResponse, data: unknown, status = 200): void {
  // CORS headers, when the caller's origin is allowed, were set on the
  // response at the top of the request handler.
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data, null, 2));
}

function error(
  res: http.ServerResponse,
  message: string,
  status = 400
): void {
  json(res, { error: message }, status);
}

export const server = http.createServer(async (req, res) => {
  // Only an allowed origin gets CORS headers. A browser page from any other
  // site is refused by the browser; tools with no Origin header (curl, a
  // server) are unaffected.
  for (const [name, value] of Object.entries(corsHeaders(req.headers.origin))) {
    res.setHeader(name, value);
  }

  // CORS preflight
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url || "/", `http://localhost:${PORT}`);
  const path = url.pathname;

  try {
    // Health check
    if (path === "/api/health" && req.method === "GET") {
      json(res, {
        status: "ok",
        service: "access-to-health-api",
        version: "3.2.0",
        endpoints: [
          "POST /api/screen",
          "POST /api/roi",
          "POST /api/campaign",
          "GET /api/apha?q=query",
          "GET /api/roi/compare?budget=100000",
          "GET /api/roi/list",
        ],
      });
      return;
    }

    // SDOH Quick Screen
    if (path === "/api/screen" && req.method === "POST") {
      const body = await parseJson(req);

      if (body.tool === "quick_screen" || !body.tool) {
        const result = scoreQuickScreen({
          foodHousingUtilities: !!body.foodHousingUtilities,
          transportation: !!body.transportation,
          medication: !!body.medication,
          safety: body.safety !== false, // default to safe
          depression: !!body.depression,
        });
        json(res, result);
      } else if (body.tool === "prapare" || body.tool === "ahc") {
        if (!body.domains || !Array.isArray(body.domains)) {
          error(res, "domains array required for PRAPARE/AHC screening");
          return;
        }
        const result = scoreScreening(body.tool, body.domains);
        json(res, result);
      } else {
        error(res, "Invalid tool. Use: quick_screen, prapare, ahc");
      }
      return;
    }

    // ROI Calculator
    if (path === "/api/roi" && req.method === "POST") {
      const body = await parseJson(req);
      if (!body.intervention || !body.participants) {
        error(res, "intervention and participants required");
        return;
      }
      const result = calculateROI(
        body.intervention,
        body.participants,
        body.programCost
      );
      json(res, result);
      return;
    }

    // ROI Compare
    if (path === "/api/roi/compare" && req.method === "GET") {
      const budget = parseInt(url.searchParams.get("budget") || "100000");
      const result = compareInterventions(budget);
      json(res, result);
      return;
    }

    // ROI List interventions
    if (path === "/api/roi/list" && req.method === "GET") {
      const result = compareInterventions(100000).map((r) => ({
        key: r.intervention
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "_")
          .replace(/_+$/, ""),
        name: r.intervention,
        roiRatio: r.roiRatio,
      }));
      json(res, result);
      return;
    }

    // Campaign Generator
    if (path === "/api/campaign" && req.method === "POST") {
      const body = await parseJson(req);
      if (!body.topic || !body.audience) {
        error(res, "topic and audience required");
        return;
      }
      const result = generateCampaign({
        topic: body.topic,
        audience: body.audience,
        geography: body.geography || "National",
        duration: body.duration || "3 months",
        channels: body.channels,
        equityPopulations: body.equityPopulations,
      });
      json(res, result);
      return;
    }

    // APHA Search
    if (path === "/api/apha" && req.method === "GET") {
      const query = url.searchParams.get("q");
      if (!query) {
        error(res, "q parameter required (search query)");
        return;
      }
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { searchTopics } = require("./apha-fetcher");
      const result = searchTopics(query);
      json(res, result);
      return;
    }

    // Not found
    error(res, `Not found: ${req.method} ${path}`, 404);
  } catch (e: unknown) {
    if (e instanceof HttpError) {
      error(res, e.message, e.status);
      return;
    }
    const message = e instanceof Error ? e.message : "Internal server error";
    error(res, message, 500);
  }
});

// Start listening only when this file is run directly, so tests can import it.
if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`Access to Health API running at http://${HOST}:${PORT}`);
    console.log(`Health check: http://${HOST}:${PORT}/api/health`);
    console.log();
    console.log("Endpoints:");
    console.log("  POST /api/screen     — SDOH Quick Screen");
    console.log("  POST /api/roi        — ROI calculation");
    console.log("  POST /api/campaign   — Campaign generation");
    console.log("  GET  /api/apha?q=... — APHA topic search");
    console.log("  GET  /api/roi/compare?budget=N — Compare interventions");
    console.log("  GET  /api/roi/list   — List all interventions");
  });
}
