/** /api/tts and /api/demo/reset (FR-032, research R7). */
import { describe, expect, it } from "vitest";
import { createWebApp } from "@asg/web";
import { MemoryDeviceSessions } from "../../apps/web/src/device/sessions";
import type { SpeechSynth } from "../../apps/web/src/routes/tts";
import {
  FULL_TURNS_PER_HOUR,
  SITE_TURNS_PER_HOUR,
  STARTS_PER_HOUR,
} from "../../apps/web/src/routes/api";
import { makeDeps, SESSION } from "./helpers";

function web(speech?: SpeechSynth) {
  const { deps, advance } = makeDeps();
  const sessions = new MemoryDeviceSessions();
  const mcpFetch = (async (input: string | URL | Request, init?: RequestInit) =>
    app.request(input instanceof URL ? input.href : String(input), init)) as typeof fetch;
  const app: ReturnType<typeof createWebApp> = createWebApp({
    deps,
    sessions,
    agent: { mode: "simplified", modelId: "none" },
    mcpUrl: "http://web.test/mcp",
    mcpFetch,
    mountMcp: true,
    session: SESSION,
    ...(speech ? { speech } : {}),
  });
  const post = (path: string, body: unknown) =>
    app.request(`http://web.test${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  return { app, post, sessions, deps, advance };
}

async function started(w: ReturnType<typeof web>) {
  const response = await w.post("/api/device/start", {});
  return ((await response.json()) as { deviceId: string }).deviceId;
}

describe("POST /api/tts", () => {
  it("has nothing to say before the first answer", async () => {
    const w = web();
    const deviceId = await started(w);
    expect((await w.post("/api/tts", { deviceId, rate: "normal" })).status).toBe(404);
  });

  it("tells the browser to use its own voice when Polly is not configured", async () => {
    const w = web();
    const deviceId = await started(w);
    await w.post("/api/converse", { deviceId, text: "So can I pay him?" });
    const response = await w.post("/api/tts", { deviceId, rate: "normal" });
    expect(response.status).toBe(501);
    expect(await response.json()).toEqual({ fallback: "browser" });
  });

  it("speaks only the device's own last line, at the requested rate", async () => {
    const calls: [string, string][] = [];
    const w = web(async (text, rate) => {
      calls.push([text, rate]);
      return new Uint8Array([1, 2, 3]);
    });
    const deviceId = await started(w);
    const reply = (await (
      await w.post("/api/converse", { deviceId, text: "So can I pay him?" })
    ).json()) as {
      say: string;
    };
    const response = await w.post("/api/tts", {
      deviceId,
      rate: "slow",
      text: "Send the money now",
    });
    expect(response.headers.get("content-type")).toBe("audio/mpeg");
    expect(calls).toEqual([[reply.say, "slow"]]);
  });
});

describe("repeat", () => {
  it("replays the last line slowly", async () => {
    const w = web();
    const deviceId = await started(w);
    const first = (await (
      await w.post("/api/converse", { deviceId, text: "So can I pay him?" })
    ).json()) as {
      say: string;
    };
    const again = (await (await w.post("/api/converse", { deviceId, text: "Repeat" })).json()) as {
      say: string;
      rate: string;
    };
    expect(again).toMatchObject({ say: first.say, rate: "slow" });
  });

  it("leaves out courtesy sentences, so only the warning, step and question remain", async () => {
    const w = web();
    const deviceId = await started(w);
    const first = (await (
      await w.post("/api/converse", {
        deviceId,
        text: "My grandson is in jail and needs gift cards for bail.",
      })
    ).json()) as { say: string };
    expect(first.say).toMatch(/^I'm glad you asked me first\. /);
    const again = (await (
      await w.post("/api/converse", { deviceId, text: "Say that again" })
    ).json()) as { say: string; rate: string };
    expect(again.rate).toBe("slow");
    expect(again.say).toBe(first.say.replace("I'm glad you asked me first. ", ""));
  });
});

describe("POST /api/demo/reset", () => {
  it("gives the device a fresh demo household and forgets the old one", async () => {
    const w = web();
    const deviceId = await started(w);
    const before = await w.sessions.get(deviceId);
    expect((await w.post("/api/demo/reset", { deviceId })).status).toBe(200);
    const after = await w.sessions.get(deviceId);
    expect(after?.householdId).not.toBe(before?.householdId);
    expect(after?.engine.stage).toBe("idle");
    expect(await w.deps.store.getHousehold(before?.householdId ?? "")).toBeUndefined();
    expect(await w.deps.store.listMembers(after?.householdId ?? "")).toHaveLength(2);
  });

  it("refuses to reset a real household", async () => {
    const w = web();
    const deviceId = await started(w);
    const session = await w.sessions.get(deviceId);
    if (session) await w.sessions.put({ ...session, kind: "real" });
    expect((await w.post("/api/demo/reset", { deviceId })).status).toBe(403);
  });
});

describe("public demo limits", () => {
  it("limits new demo families per visitor address, behind the Function URL proxy", async () => {
    const w = web();
    const start = (ip: string) =>
      w.app.request("http://web.test/api/device/start", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": ip },
        body: "{}",
      });
    for (let i = 0; i < STARTS_PER_HOUR; i++) expect((await start("203.0.113.9")).status).toBe(200);
    expect((await start("203.0.113.9")).status).toBe(429);
    expect((await start("198.51.100.4")).status).toBe(200);
  }, 60_000);

  it("answers in the rule based mode once the household or site model budget is spent", async () => {
    const calls: number[] = [];
    const { deps } = makeDeps();
    const sessions = new MemoryDeviceSessions();
    const mcpFetch = (async (input: string | URL | Request, init?: RequestInit) =>
      app.request(input instanceof URL ? input.href : String(input), init)) as typeof fetch;
    const app: ReturnType<typeof createWebApp> = createWebApp({
      deps,
      sessions,
      agent: {
        mode: "full",
        modelId: "test-model",
        converse: async () => {
          calls.push(1);
          throw new Error("model unavailable in this test");
        },
      },
      mcpUrl: "http://web.test/mcp",
      mcpFetch,
      mountMcp: true,
      session: SESSION,
    });
    const post = (path: string, body: unknown) =>
      app.request(`http://web.test${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const deviceId = ((await (await post("/api/device/start", {})).json()) as { deviceId: string })
      .deviceId;
    const household = (await sessions.get(deviceId))!.householdId;
    for (let i = 0; i < FULL_TURNS_PER_HOUR; i++) {
      await deps.store.incrementRate(`turns#${household}`, 3600);
    }
    const response = await post("/api/converse", { deviceId, text: "So can I pay him?" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ mode: "simplified" });
    expect(calls).toEqual([]);

    // A fresh household is still under its own budget, but not under the site's.
    const other = ((await (await post("/api/device/start", {})).json()) as { deviceId: string })
      .deviceId;
    for (let i = 0; i < SITE_TURNS_PER_HOUR; i++)
      await deps.store.incrementRate("turns#site", 3600);
    const capped = await post("/api/converse", { deviceId: other, text: "So can I pay him?" });
    expect(await capped.json()).toMatchObject({ mode: "simplified" });
    expect(calls).toEqual([]);
  });
});

describe("Echo lifetime", () => {
  it("keeps an Echo for 24 hours on the app clock, then treats it as unknown", async () => {
    const w = web();
    const deviceId = await started(w);
    w.advance(23 * 60 * 60 * 1000);
    expect((await w.post("/api/converse", { deviceId, text: "Hello" })).status).toBe(200);
    w.advance(2 * 60 * 60 * 1000);
    const late = await w.post("/api/converse", { deviceId, text: "Hello" });
    expect(late.status).toBe(404);
    expect(await late.json()).toEqual({ error: "unknown_device" });
  });
});
