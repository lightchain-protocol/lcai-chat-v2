import { keccak256, stringToBytes } from "viem";
import { describe, expect, it } from "vitest";
import { servedModelLabel } from "./served-model";

const id = (name: string) => keccak256(stringToBytes(name));

const LLAMA = { id: id("llama3-8b"), name: "llama3-8b" };
const MISTRAL = { id: id("mistral-small:24b"), name: "mistral-small:24b" };

describe("servedModelLabel", () => {
  it("names the session's model when it matches what was picked", () => {
    expect(
      servedModelLabel({
        sessionModelId: MISTRAL.id,
        recordedName: "mistral-small:24b",
        models: [LLAMA, MISTRAL],
      })
    ).toEqual({ label: "mistral-small:24b" });
  });

  it("names the session's model, not the pick, when they differ", () => {
    // A prompt sent with mistral picked that ran in a llama3-8b session.
    expect(
      servedModelLabel({
        sessionModelId: LLAMA.id,
        recordedName: "mistral-small:24b",
        models: [LLAMA, MISTRAL],
      })
    ).toEqual({ label: "llama3-8b", picked: "mistral-small:24b" });
  });

  it("matches a model with no live worker by the hash of its name", () => {
    // Offline models drop out of the live list; that is not a mismatch.
    expect(
      servedModelLabel({
        sessionModelId: MISTRAL.id,
        recordedName: "mistral-small:24b",
        models: [LLAMA],
      })
    ).toEqual({ label: "mistral-small:24b" });
  });

  it("shows an unknown session model shortened, never as the pick", () => {
    const unknown = id("some-other-model");
    expect(
      servedModelLabel({
        sessionModelId: unknown,
        recordedName: "mistral-small:24b",
        models: [LLAMA],
      })
    ).toEqual({
      label: `${unknown.slice(0, 10)}…${unknown.slice(-4)}`,
      picked: "mistral-small:24b",
    });
  });

  it("falls back to the recorded name before the chain read lands", () => {
    expect(servedModelLabel({ recordedName: "llama3-8b", models: [] })).toEqual(
      { label: "llama3-8b" }
    );
    expect(servedModelLabel({ models: [] })).toBeUndefined();
  });
});
