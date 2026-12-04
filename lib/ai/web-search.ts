/**
 * Web Search Integration using Google Serper API or Keenable.
 * Serper remains the default when SERPER_API_KEY is set.
 * Mirrors the search implementation from chat-api-service
 */

export type SearchResult = {
  title: string;
  url: string;
  snippet: string;
  isAnswerBox: boolean;
  position?: number;
  date?: string;
};

export type WebSearchResult = {
  success: boolean;
  context: string;
  sources: string[];
  urls: string[];
  method: string;
  error?: string;
};

type SerperPayload = {
  answerBox?: { title?: string; answer?: string; snippet?: string };
  organic?: { title?: string; link?: string; snippet?: string; position?: number; date?: string }[];
  news?: { title?: string; link?: string; snippet?: string; date?: string }[];
  knowledgeGraph?: { title?: string; description?: string };
};

type KeenablePayload = {
  results?: { title?: string; url?: string; snippet?: string }[];
};

function envFlag(name: string): boolean {
  return ["1", "true", "yes", "on"].includes(
    String(process.env[name] ?? "").trim().toLowerCase()
  );
}

export function chosenSearchProvider(): "serper" | "keenable" | "" {
  const explicit = String(process.env.SEARCH_PROVIDER ?? "")
    .trim()
    .toLowerCase();
  const serperKey = Boolean(process.env.SERPER_API_KEY);
  const keenableKey = Boolean(String(process.env.KEENABLE_API_KEY ?? "").trim());
  const keenableKeyless = envFlag("KEENABLE_KEYLESS");
  if (explicit === "keenable" || explicit === "serper") {
    return explicit;
  }
  if (serperKey) return "serper";
  if (keenableKey || keenableKeyless) return "keenable";
  return "";
}

export function searchConfigured(): boolean {
  const provider = chosenSearchProvider();
  if (provider === "serper") return Boolean(process.env.SERPER_API_KEY);
  if (provider === "keenable") {
    return Boolean(String(process.env.KEENABLE_API_KEY ?? "").trim()) ||
      envFlag("KEENABLE_KEYLESS");
  }
  return false;
}

export type FetchedSearch = {
  provider: "serper" | "keenable";
  items: SearchResult[];
  answerBox?: SerperPayload["answerBox"];
  knowledgeGraph?: SerperPayload["knowledgeGraph"];
};

export async function fetchSearchItems(
  query: string,
  maxResults = 5
): Promise<FetchedSearch> {
  const provider = chosenSearchProvider();
  if (provider === "keenable") {
    return fetchKeenable(query, maxResults);
  }
  if (provider === "serper") {
    return fetchSerper(query, maxResults);
  }
  throw new Error("Search service not configured");
}

async function fetchSerper(query: string, maxResults: number): Promise<FetchedSearch> {
  const apiKey = process.env.SERPER_API_KEY;
  if (!apiKey) {
    throw new Error("SERPER_API_KEY missing");
  }
  const response = await fetch("https://google.serper.dev/search", {
    method: "POST",
    headers: {
      "X-API-KEY": apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      q: query,
      num: maxResults,
    }),
  });
  if (!response.ok) {
    throw new Error(`Serper API error: ${response.status}`);
  }
  const searchResults = (await response.json()) as SerperPayload;
  const results: SearchResult[] = [];

  const answerBox = searchResults.answerBox;
  if (answerBox?.answer) {
    results.push({
      title: answerBox.title || "Direct Answer",
      url: "",
      snippet: `Answer: ${answerBox.answer}`,
      isAnswerBox: true,
    });
  }

  const organic = searchResults.organic || [];
  for (const item of organic.slice(0, maxResults - results.length)) {
    results.push({
      title: item.title || "Result",
      url: item.link || "",
      snippet: (item.snippet || "").trim(),
      isAnswerBox: false,
      position: item.position,
      date: item.date,
    });
  }

  const news = searchResults.news || [];
  if (news.length > 0 && results.length < maxResults) {
    for (const item of news.slice(0, maxResults - results.length)) {
      const date = item.date || "";
      let snippet = item.snippet || "";
      if (date && snippet) {
        snippet = `[${date}] ${snippet}`;
      }
      results.push({
        title: item.title || "News",
        url: item.link || "",
        snippet: snippet.trim(),
        isAnswerBox: false,
      });
    }
  }

  return {
    provider: "serper",
    items: results,
    answerBox: searchResults.answerBox,
    knowledgeGraph: searchResults.knowledgeGraph,
  };
}

async function fetchKeenable(query: string, maxResults: number): Promise<FetchedSearch> {
  const key = String(process.env.KEENABLE_API_KEY ?? "").trim();
  const keyless = !key && envFlag("KEENABLE_KEYLESS");
  if (!key && !keyless) {
    throw new Error("KEENABLE_API_KEY missing");
  }
  const response = await fetch(
    key ? "https://api.keenable.ai/v1/search" : "https://api.keenable.ai/v1/search/public",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(key ? { "X-API-Key": key } : { "X-Keenable-Title": "lcai-chat-v2" }),
      },
      body: JSON.stringify({ query, max_results: maxResults }),
    }
  );
  if (!response.ok) {
    throw new Error(`Keenable API error: ${response.status}`);
  }
  const data = (await response.json()) as KeenablePayload;
  const items = (data.results || []).slice(0, maxResults).map((item, index) => ({
    title: item.title || "Result",
    url: item.url || "",
    snippet: (item.snippet || "").trim(),
    isAnswerBox: false,
    position: index + 1,
  }));
  return { provider: "keenable", items };
}

/**
 * Perform a web search using Serper (default) or Keenable.
 */
export async function performWebSearch(
  query: string,
  maxResults = 5
): Promise<WebSearchResult> {
  if (!searchConfigured()) {
    console.warn("Web search is not configured - set SERPER_API_KEY or KEENABLE_API_KEY");
    return {
      success: false,
      context: "",
      sources: [],
      urls: [],
      method: "disabled",
      error: "Search service not configured (SERPER_API_KEY or KEENABLE_API_KEY missing)",
    };
  }

  try {
    const fetched = await fetchSearchItems(query, maxResults);
    const results = fetched.items;

    if (!results.length) {
      return {
        success: false,
        context: "",
        sources: [],
        urls: [],
        method: "no_results",
        error: "No search results found",
      };
    }

    const contextParts: string[] = [];
    const sources: string[] = [];
    const urls: string[] = [];

    for (const result of results) {
      if (result.isAnswerBox) {
        contextParts.push(`Answer Box: ${result.snippet}`);
      } else {
        contextParts.push(`${result.title}\n${result.url}\n${result.snippet}`);
        sources.push(`${result.title} - ${result.url}`);
        urls.push(result.url);
      }
    }

    return {
      success: true,
      context: contextParts.join("\n\n"),
      sources,
      urls,
      method: fetched.provider === "keenable" ? "keenable" : "google_serper",
    };
  } catch (error) {
    const message = String(error);
    if (message.includes("API error:")) {
      return {
        success: false,
        context: "",
        sources: [],
        urls: [],
        method: "error",
        error: message,
      };
    }
    console.error("Web search failed:", error);
    return {
      success: false,
      context: "",
      sources: [],
      urls: [],
      method: "error",
      error: message,
    };
  }
}
