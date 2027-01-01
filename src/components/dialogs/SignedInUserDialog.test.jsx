import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { stopForChangedUser } from "../../actions";
import { SIGNED_IN_USER_KEY, setPageUser } from "../../helpers/signedInUser";
import { act, makeStore, renderWithProviders, screen, userEvent, waitFor } from "../../testing";
import messages from "../../translations/en.json";
import SignedInUserDialog from "./SignedInUserDialog";

const TITLE = messages["core.signedInUserChanged.title"];

/** What another tab does to the storage: the value, then the event the browser sends to this tab. */
const otherTabStores = (user) =>
  act(() => {
    if (user) window.localStorage.setItem(SIGNED_IN_USER_KEY, JSON.stringify(user));
    else window.localStorage.clear();
    window.dispatchEvent(new StorageEvent("storage", { key: user ? SIGNED_IN_USER_KEY : null }));
  });

const setup = () => {
  const store = makeStore();
  store.dispatch({ type: "CORE_USERS_CURRENT_USER_RESP", payload: { id: "id-agent", username: "agent" } });
  setPageUser("id-agent");
  renderWithProviders(<SignedInUserDialog />, { store, messages });
  return store;
};

describe("SignedInUserDialog", () => {
  const realLocation = window.location;

  beforeEach(() => {
    Object.defineProperty(window, "location", {
      configurable: true,
      writable: true,
      value: { origin: "http://localhost", pathname: "/", href: "", reload: vi.fn() },
    });
  });

  afterEach(() => {
    Object.defineProperty(window, "location", { configurable: true, writable: true, value: realLocation });
    window.localStorage.clear();
    setPageUser(null);
  });

  it("is closed while the page's user is signed in", () => {
    setup();

    expect(screen.queryByText(TITLE)).toBeNull();
  });

  it.each([
    ["signs another user in", "id-admin"],
    ["signs out", null],
  ])("opens as soon as another tab %s, and reloads the page on confirmation", async (_, user) => {
    setup();

    otherTabStores(user);

    expect(screen.getByText(TITLE)).toBeTruthy();
    expect(screen.getByText(messages["core.signedInUserChanged.message"])).toBeTruthy();
    await userEvent.click(screen.getByText("ok"));
    expect(window.location.reload).toHaveBeenCalledTimes(1);
  });

  it("closes when the page's user signs in again from another tab", async () => {
    setup();
    otherTabStores(null);
    expect(screen.getByText(TITLE)).toBeTruthy();

    otherTabStores("id-agent");

    await waitFor(() => expect(screen.queryByText(TITLE)).toBeNull());
    expect(window.location.reload).not.toHaveBeenCalled();
  });

  it("closes on cancel and opens again at the next request", async () => {
    const store = setup();
    otherTabStores("id-admin");

    await userEvent.click(screen.getByText("cancel"));
    await waitFor(() => expect(screen.queryByText(TITLE)).toBeNull());
    act(() => {
      expect(store.dispatch(stopForChangedUser())).toMatchObject({ error: true, notSent: true });
    });

    expect(screen.getByText(TITLE)).toBeTruthy();
    expect(window.location.reload).not.toHaveBeenCalled();
  });

  it("ignores the other changes of the storage", () => {
    setup();

    act(() => {
      window.localStorage.setItem("csrfToken", JSON.stringify("renewed"));
      window.dispatchEvent(new StorageEvent("storage", { key: "csrfToken" }));
    });

    expect(screen.queryByText(TITLE)).toBeNull();
  });
});
