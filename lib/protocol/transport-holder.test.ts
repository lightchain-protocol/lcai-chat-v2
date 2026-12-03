import { describe, expect, it, vi } from "vitest";
import { TransportHolder } from "./transport-holder";

type Fake = { modelId: string; release: ReturnType<typeof vi.fn<() => void>> };

const fake = (modelId: string): Fake => ({
  modelId,
  release: vi.fn<() => void>(),
});

/** A build the test settles by hand, to land a take() while it is running. */
function deferredBuild(modelId: string) {
  let settle: ((t: Fake) => void) | null = null;
  const transport = fake(modelId);
  const build = vi.fn(
    () =>
      new Promise<Fake>((resolve) => {
        settle = resolve;
      })
  );
  return { build, transport, settle: () => settle?.(transport) };
}

describe("TransportHolder", () => {
  it("shares one build between concurrent callers", async () => {
    const holder = new TransportHolder<Fake>();
    const built = fake("A");
    const build = vi.fn(() => Promise.resolve(built));

    const [first, second] = await Promise.all([
      holder.get(build),
      holder.get(build),
    ]);

    expect(build).toHaveBeenCalledTimes(1);
    expect(first).toBe(built);
    expect(second).toBe(built);
    expect(holder.installed).toBe(built);
  });

  it("never installs a build that a model switch overtook", async () => {
    const holder = new TransportHolder<Fake>();
    const old = deferredBuild("llama3-8b");

    // The warm for the old model starts resolving…
    const warm = holder.get(old.build);
    // …the user switches models before it settles…
    holder.take();
    // …and sends, which builds for the new model.
    const current = fake("mistral-small:24b");
    const send = holder.get(() => Promise.resolve(current));
    old.settle();

    expect(await send).toBe(current);
    // The overtaken caller retries and lands on the current transport too.
    expect(await warm).toBe(current);
    expect(holder.installed).toBe(current);
    expect(old.transport.release).toHaveBeenCalledTimes(1);
  });

  it("rebuilds after take() for the caller that was waiting", async () => {
    const holder = new TransportHolder<Fake>();
    const old = deferredBuild("llama3-8b");
    const current = fake("mistral-small:24b");
    let calls = 0;
    // The same builder reads the selection at call time, as the hook's does.
    const build = () => {
      calls++;
      return calls === 1 ? old.build() : Promise.resolve(current);
    };

    const pending = holder.get(build);
    holder.take();
    old.settle();

    expect(await pending).toBe(current);
    expect(old.transport.release).toHaveBeenCalledTimes(1);
  });

  it("take() returns the installed transport and empties the slot", async () => {
    const holder = new TransportHolder<Fake>();
    const built = fake("A");
    await holder.get(() => Promise.resolve(built));

    expect(holder.take()).toBe(built);
    expect(holder.installed).toBeNull();
    expect(holder.take()).toBeNull();
  });

  it("lets a failed build be retried", async () => {
    const holder = new TransportHolder<Fake>();
    await expect(
      holder.get(() => Promise.reject(new Error("no models")))
    ).rejects.toThrow("no models");

    const built = fake("A");
    expect(await holder.get(() => Promise.resolve(built))).toBe(built);
  });
});
