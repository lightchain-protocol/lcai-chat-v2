import { afterEach, describe, expect, it, vi } from "vitest";
import { chosenSearchProvider, performWebSearch, searchConfigured } from "./web-search";

const KEYS = [
  "SERPER_API_KEY",
  "KEENABLE_API_KEY",
  "KEENABLE_KEYLESS",
  "SEARCH_PROVIDER",
] as const;

afterEach(() => {
  for (const name of KEYS) {
    delete process.env[name];
  }
  vi.unstubAllGlobals();
});

describe("search provider selection", () => {
  it("is disabled with no keys", () => {
    expect(searchConfigured()).toBe(false);
    expect(chosenSearchProvider()).toBe("");
  });

  it("keeps Serper when both keys are set", () => {
    process.env.SERPER_API_KEY = "s";
    process.env.KEENABLE_API_KEY = "k";
    expect(chosenSearchProvider()).toBe("serper");
  });

  it("uses Keenable when only KEENABLE_API_KEY is set", () => {
    process.env.KEENABLE_API_KEY = "k";
    expect(chosenSearchProvider()).toBe("keenable");
    expect(searchConfigured()).toBe(true);
  });

  it("honors SEARCH_PROVIDER=keenable over a Serper key", () => {
    process.env.SERPER_API_KEY = "s";
    process.env.KEENABLE_API_KEY = "k";
    process.env.SEARCH_PROVIDER = "keenable";
    expect(chosenSearchProvider()).toBe("keenable");
  });
});

describe("performWebSearch", () => {
  it("calls Serper by default when a Serper key is set", async () => {
    process.env.SERPER_API_KEY = "serper-key";
    process.env.KEENABLE_API_KEY = "keenable-key";
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        organic: [{ title: "A", link: "https://example.com", snippet: "B" }],
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await performWebSearch("latest rust");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://google.serper.dev/search");
    expect(result.success).toBe(true);
    expect(result.method).toBe("google_serper");
    expect(result.urls).toEqual(["https://example.com"]);
  });

  it("calls Keenable when only KEENABLE_API_KEY is set", async () => {
    process.env.KEENABLE_API_KEY = "keenable-key";
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      expect(headers["X-API-Key"]).toBe("keenable-key");
      return {
        ok: true,
        json: async () => ({
          results: [{ title: "A", url: "https://example.com", snippet: "B" }],
        }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);
    const result = await performWebSearch("latest rust");
    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.keenable.ai/v1/search");
    expect(result.success).toBe(true);
    expect(result.method).toBe("keenable");
    expect(result.urls).toEqual(["https://example.com"]);
  });
});
