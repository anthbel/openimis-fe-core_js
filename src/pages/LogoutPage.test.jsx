import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import LogoutPage from "./LogoutPage";
import { renderWithProviders, waitFor } from "../testing";
import messages from "../translations/en.json";

const json = (body) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });

const alertOf = (store) => store.getState().core.alert;

describe("LogoutPage", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it.each([
    ["the server cannot be reached", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["the server refuses the sign-out", async () => json({ errors: [{ message: "refused" }], data: { logout: null } })],
  ])("says that the account may open again when %s", async (_, answer) => {
    fetchMock.mockImplementation(answer);

    const { store } = renderWithProviders(<LogoutPage />, { messages });

    await waitFor(() => expect(alertOf(store)).toBeDefined());
    expect(alertOf(store).title).toBe(messages["core.logoutIncomplete.title"]);
    expect(alertOf(store).message).toBe(messages["core.logoutIncomplete.message"]);
    expect(alertOf(store).message).toContain("reloading the page may open your account again");
    expect(alertOf(store).message).not.toMatch(/signed out/i);
  });

  it("shows the English text to a language that does not translate it", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));

    const { store } = renderWithProviders(<LogoutPage />, { locale: "fr" });

    await waitFor(() => expect(alertOf(store)).toBeDefined());
    expect(alertOf(store).title).toBe(messages["core.logoutIncomplete.title"]);
    expect(alertOf(store).message).toBe(messages["core.logoutIncomplete.message"]);
  });

  it("raises no alert once the server confirms the sign-out", async () => {
    fetchMock.mockImplementation(async () => json({ data: { logout: { success: true } } }));

    const { store } = renderWithProviders(<LogoutPage />, { messages });

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(alertOf(store)).toBeUndefined();
  });
});
