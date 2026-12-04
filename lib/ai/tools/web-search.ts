import { tool } from "ai";
import { z } from "zod";
import { fetchSearchItems, searchConfigured } from "../web-search";

export const webSearch = tool({
  description:
    "Search the web for up-to-date information. Returns the top search results including titles, URLs, and descriptions.",
  inputSchema: z.object({
    query: z
      .string()
      .min(1)
      .max(200)
      .describe("The search query to look up on the web"),
    maxResults: z
      .number()
      .min(1)
      .max(10)
      .optional()
      .default(5)
      .describe("Maximum number of search results to return (1-10)"),
  }),
  execute: async ({ query, maxResults = 5 }) => {
    if (!searchConfigured()) {
      return {
        success: false,
        message: "Web search is not configured (set SERPER_API_KEY or KEENABLE_API_KEY)",
        results: [],
      };
    }

    try {
      const fetched = await fetchSearchItems(query, maxResults);
      const organic = fetched.items.filter((item) => !item.isAnswerBox);
      if (organic.length === 0) {
        return {
          success: false,
          message: `No results found for query: "${query}"`,
          results: [],
        };
      }

      const formattedResults = organic.slice(0, maxResults).map((result, index) => ({
        position: result.position ?? index + 1,
        title: result.title,
        url: result.url,
        description: result.snippet || "No description available",
        date: result.date,
      }));

      return {
        success: true,
        query,
        totalResults: formattedResults.length,
        results: formattedResults,
        answerBox: fetched.answerBox,
        knowledgeGraph: fetched.knowledgeGraph,
      };
    } catch (error) {
      return {
        success: false,
        message: `Error performing search: ${error instanceof Error ? error.message : "Unknown error"}`,
        results: [],
      };
    }
  },
});
