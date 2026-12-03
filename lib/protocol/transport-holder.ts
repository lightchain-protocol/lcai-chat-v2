/**
 * Holds the one transport a chat sends through.
 *
 * Building a transport is async (the model selection is resolved against the
 * gateway first), so a model switch can land while a build is still running.
 * Without care, that build would finish and install a transport for the model
 * the user just switched away from, and the next prompt would open a session
 * for it and be charged at its price. `take()` therefore invalidates any build
 * in flight: when it settles it is released instead of installed, and the
 * caller waiting on it gets a transport built for the current selection.
 *
 * Concurrent `get()` calls share one build, so a pre-warm on the first
 * keystroke and a send on Enter never open two sessions.
 */
export class TransportHolder<T extends object & { release(): void }> {
  #current: T | null = null;
  /** Overtaken builds already released, so no caller releases one twice. */
  readonly #discarded = new WeakSet<T>();
  #pending: Promise<T> | null = null;
  #generation = 0;

  /** The installed transport, or null while none is built. */
  get installed(): T | null {
    return this.#current;
  }

  /**
   * Returns the installed transport, building one with `build` if there is
   * none. A build that a `take()` overtook is released and retried.
   */
  async get(build: () => Promise<T>): Promise<T> {
    for (;;) {
      if (this.#current) {
        return this.#current;
      }
      const generation = this.#generation;
      if (!this.#pending) {
        const pending = build();
        this.#pending = pending;
        // Clear the slot however the build ends, but only if a take() has not
        // already replaced it with a newer build.
        pending
          .finally(() => {
            if (this.#pending === pending) {
              this.#pending = null;
            }
          })
          .catch(() => {
            // The awaiting callers see the rejection; this chain only cleans up.
          });
      }
      const pending = this.#pending;
      const built = await pending;
      if (generation === this.#generation) {
        // Every caller that shared this build lands here; the first installs.
        this.#current ??= built;
        return this.#current;
      }
      // Overtaken by take(). The first caller to notice releases the stale
      // transport; later ones see it already gone and simply retry.
      if (this.#discarded.has(built)) {
        continue;
      }
      this.#discarded.add(built);
      built.release();
    }
  }

  /**
   * Removes the installed transport and invalidates any build in flight.
   * Returns the removed transport so the caller can release or destroy it.
   */
  take(): T | null {
    this.#generation++;
    this.#pending = null;
    const taken = this.#current;
    this.#current = null;
    return taken;
  }
}
