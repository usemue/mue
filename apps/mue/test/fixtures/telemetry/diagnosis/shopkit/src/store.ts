// A minimal observable store: shallow-merged updates, synchronous notification.

export type Listener<S> = (state: S, previous: S) => void;
export type Update<S> = Partial<S> | ((state: S) => Partial<S>);

export interface Store<S> {
  get(): S;
  set(update: Update<S>): void;
  subscribe(listener: Listener<S>): () => void;
}

export function createStore<S extends object>(initial: S): Store<S> {
  let state = initial;
  const listeners = new Set<Listener<S>>();
  return {
    get: () => state,
    set(update) {
      const patch = typeof update === "function" ? update(state) : update;
      const previous = state;
      state = { ...state, ...patch };
      for (const listener of [...listeners]) listener(state, previous);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
