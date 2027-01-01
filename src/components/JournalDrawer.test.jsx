import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, makeStore, relayPage, renderWithProviders, screen } from "@openimis/fe-core/testing";

import JournalDrawer from "./JournalDrawer";
import { journalize, stopForChangedUser } from "../actions";
import { SIGNED_IN_USER_KEY, setPageUser } from "../helpers/signedInUser";
import messages from "../translations/en.json";
import SignedInUserDialog from "./dialogs/SignedInUserDialog";

const CLIENT_MUTATION_ID = "d3a1";
const LABEL = "Create pricelist Foo";

const mutationLogs = (nodes) => ({ payload: { data: { mutationLogs: relayPage(nodes) } } });

/** The journal only starts on its own if history has not been loaded yet; hand it an empty one. */
const readyStore = () => {
  const store = makeStore();
  store.dispatch({ type: "CORE_HISTORICAL_MUTATIONS_RESP", ...mutationLogs([]) });
  return store;
};

const completed = (status = 2) => ({
  type: "CORE_MUTATION_RESP",
  ...mutationLogs([{ status, clientMutationId: CLIENT_MUTATION_ID, clientMutationLabel: LABEL }]),
});

describe("JournalDrawer", () => {
  it("pops a success snackbar when a mutation it saw processing completes", () => {
    const store = readyStore();
    renderWithProviders(<JournalDrawer />, { store });

    act(() => {
      store.dispatch(journalize({ clientMutationId: CLIENT_MUTATION_ID, clientMutationLabel: LABEL }));
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    act(() => {
      store.dispatch(completed());
    });

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(LABEL);
    expect(alert.className).toMatch(/colorSuccess|standardSuccess|filledSuccess/);
  });

  it("marks the snackbar as an error when the mutation failed", () => {
    const store = readyStore();
    renderWithProviders(<JournalDrawer />, { store });

    act(() => {
      store.dispatch(journalize({ clientMutationId: CLIENT_MUTATION_ID, clientMutationLabel: LABEL }));
    });
    act(() => {
      store.dispatch(completed(1));
    });

    expect(screen.getByRole("alert").className).toMatch(/Error/);
  });

  // A mutation the backend ran inline is journalled with its final status and
  // never passes through 0; it gets the same notice as a queued one (OP-3179).
  it("announces a mutation that lands already final", () => {
    const store = readyStore();
    renderWithProviders(<JournalDrawer />, { store });

    act(() => {
      store.dispatch(completed());
    });

    expect(screen.getByRole("alert")).toHaveTextContent(LABEL);
  });

  it("stays quiet for finished mutations replayed by the history load after a reload", () => {
    const store = makeStore();
    store.dispatch({ type: "CORE_HISTORICAL_MUTATIONS_REQ" });
    renderWithProviders(<JournalDrawer />, { store });

    act(() => {
      store.dispatch({
        type: "CORE_HISTORICAL_MUTATIONS_RESP",
        ...mutationLogs([
          { id: btoa("MutationLogGQLType:1"), status: 2, clientMutationId: CLIENT_MUTATION_ID, clientMutationLabel: LABEL },
        ]),
      });
    });

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  describe("while the user of the page is no longer the one signed in", () => {
    const TITLE = messages["core.signedInUserChanged.title"];

    /** What another tab does to the storage: the value, then the event the browser sends to this tab. */
    const otherTabSignsIn = (user) =>
      act(() => {
        window.localStorage.setItem(SIGNED_IN_USER_KEY, JSON.stringify(user));
        window.dispatchEvent(new StorageEvent("storage", { key: SIGNED_IN_USER_KEY }));
      });
    const wait = (milliseconds) => act(() => vi.advanceTimersByTimeAsync(milliseconds));

    afterEach(() => {
      vi.useRealTimers();
      setPageUser(null);
      window.localStorage.clear();
    });

    it("leaves the reload prompt closed once cancelled, and follows the mutation again when that user is back", async () => {
      vi.useFakeTimers();
      const fetch = vi.fn(
        async () =>
          new Response(JSON.stringify({ data: { mutationLogs: relayPage([]) } }), {
            headers: { "Content-Type": "application/json" },
          }),
      );
      vi.stubGlobal("fetch", fetch);
      const store = readyStore();
      store.dispatch({ type: "CORE_USERS_CURRENT_USER_RESP", payload: { id: "id-agent", username: "agent" } });
      setPageUser("id-agent");
      renderWithProviders(
        <>
          <JournalDrawer />
          <SignedInUserDialog />
        </>,
        { store, messages },
      );
      act(() => {
        store.dispatch(journalize({ clientMutationId: CLIENT_MUTATION_ID, clientMutationLabel: LABEL }));
      });
      await wait(2000);
      expect(fetch).toHaveBeenCalledTimes(1);

      otherTabSignsIn("id-admin");
      fireEvent.click(screen.getByText("cancel"));
      await wait(10000);
      expect(screen.queryByText(TITLE)).toBeNull();
      expect(fetch).toHaveBeenCalledTimes(1);

      act(() => {
        store.dispatch(stopForChangedUser());
      });
      expect(screen.getByText(TITLE)).toBeInTheDocument();

      otherTabSignsIn("id-agent");
      await wait(2000);
      expect(screen.queryByText(TITLE)).toBeNull();
      expect(fetch).toHaveBeenCalledTimes(2);
    });
  });
});
