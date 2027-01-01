import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SIGNED_IN_USER_KEY, setPageUser } from "../helpers/signedInUser";
import { act, makeStore, renderWithProviders } from "../testing";
import RefreshAuthToken from "./RefreshAuthToken";

const TWO_MINUTES = 2 * 60 * 1000;

describe("RefreshAuthToken", () => {
  let store;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ data: { refreshToken: { refreshExpiresIn: 1 } } }), {
            headers: { "Content-Type": "application/json" },
          }),
      ),
    );
    store = makeStore();
    store.dispatch({ type: "CORE_USERS_CURRENT_USER_RESP", payload: { id: "id-agent", username: "agent" } });
    setPageUser("id-agent");
    renderWithProviders(<RefreshAuthToken />, { store });
  });

  afterEach(() => {
    vi.useRealTimers();
    setPageUser(null);
    window.localStorage.clear();
  });

  it("renews the token every two minutes", async () => {
    await act(() => vi.advanceTimersByTimeAsync(2 * TWO_MINUTES));

    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("neither renews it nor opens the reload prompt while the page's user is not the one signed in", async () => {
    window.localStorage.setItem(SIGNED_IN_USER_KEY, JSON.stringify("id-admin"));
    await act(() => vi.advanceTimersByTimeAsync(2 * TWO_MINUTES));

    expect(fetch).not.toHaveBeenCalled();
    expect(store.getState().core.signedInUserChanged).toBe(false);

    window.localStorage.setItem(SIGNED_IN_USER_KEY, JSON.stringify("id-agent"));
    await act(() => vi.advanceTimersByTimeAsync(TWO_MINUTES));

    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
