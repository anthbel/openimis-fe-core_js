import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import SignedInUserDialog from "../components/dialogs/SignedInUserDialog";
import { act, makeStore, renderWithProviders, screen, waitFor } from "../testing";
import messages from "../translations/en.json";
import { downloadExport } from "./downloadExport";
import { SIGNED_IN_USER_KEY, setPageUser } from "./signedInUser";

const TITLE = messages["core.signedInUserChanged.title"];

// The searchers of the modules run the returned function alone.
const WAYS = [
  ["called on its own", (_store, download) => download()],
  ["dispatched", (store, download) => store.dispatch(download)],
];

describe("downloadExport", () => {
  let store;
  let saved;

  beforeEach(() => {
    saved = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("a;b")),
    );
    window.URL.createObjectURL = vi.fn(() => "blob:export");
    window.URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function click() {
      saved.push(this.download);
    });
    store = makeStore();
    store.dispatch({ type: "CORE_USERS_CURRENT_USER_RESP", payload: { id: "id-agent", username: "agent" } });
    setPageUser("id-agent");
    renderWithProviders(<SignedInUserDialog />, { store, messages });
  });

  afterEach(() => {
    setPageUser(null);
    window.localStorage.clear();
  });

  it.each(WAYS)("fetches the file and saves it, %s", async (_, run) => {
    run(store, downloadExport("export-1", "households.csv"));

    await waitFor(() => expect(saved).toEqual(["households.csv"]));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0][0])).toContain("/core/fetch_export?export=export-1");
    expect(screen.queryByText(TITLE)).toBeNull();
  });

  it.each(WAYS)("asks for nothing and opens the reload prompt once the user has changed, %s", (_, run) => {
    window.localStorage.setItem(SIGNED_IN_USER_KEY, JSON.stringify("id-admin"));

    act(() => run(store, downloadExport("export-1", "households.csv")));

    expect(fetch).not.toHaveBeenCalled();
    expect(screen.getByText(TITLE)).toBeTruthy();
  });
});
