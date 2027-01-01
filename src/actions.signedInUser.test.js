import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiMiddleware } from "redux-api-middleware";
import { applyMiddleware, createStore } from "redux";

const thunk =
  ({ dispatch, getState }) =>
  (next) =>
  (action) =>
    typeof action === "function" ? action(dispatch, getState) : next(action);

const QUERY = "{ roles { totalCount } }";
const SAVE = `
  mutation ($input: CreateRoleMutationInput!) {
    createRole(input: $input) { internalId success }
  }
`;
const USERS = { agent: { id: "id-agent", username: "agent" }, admin: { id: "id-admin", username: "admin" } };
const USER_KEY = "signedInUser";

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** A backend that reads the signed-in user from the browser's cookie, as every tab of the browser shares it. */
const makeBrowser = () => {
  const browser = { cookie: null, requests: [] };
  browser.fetch = vi.fn(async (endpoint, { body, headers } = {}) => {
    const { query, variables } = body ? JSON.parse(body) : {};
    const name = query
      ? ["tokenAuth", "getCsrfToken", "refreshToken", "logout", "createRole", "mutationLogs", "user {", "roles"].find(
          (field) => query.includes(field),
        )
      : String(endpoint).includes("current_user")
      ? "current_user"
      : "fetch_export";
    browser.requests.push({ name, as: browser.cookie, headers });
    if (name === "tokenAuth") {
      if (variables.password !== "right")
        return json({ errors: [{ message: "INCORRECT_CREDENTIALS" }], data: { tokenAuth: null } });
      browser.cookie = variables.username;
      return json({ data: { tokenAuth: { refreshExpiresIn: 1 } } });
    }
    if (name === "logout") {
      browser.cookie = null;
      return json({ data: { logout: { success: true } } });
    }
    if (!browser.cookie) return json({ errors: [{ message: "unauthenticated" }] }, 401);
    if (name === "current_user") return json(USERS[browser.cookie]);
    if (name === "getCsrfToken") return json({ data: { getCsrfToken: { csrfToken: `csrf-${browser.cookie}` } } });
    if (name === "refreshToken") return json({ data: { refreshToken: { refreshExpiresIn: 1 } } });
    if (name === "user {") {
      const { id, username } = USERS[browser.cookie];
      return json({ data: { user: { id: btoa(`UserGQLType:${id}`), username } } });
    }
    if (name === "createRole") return json({ data: { createRole: { internalId: "1", success: true } } });
    return json({ data: { [name]: { totalCount: 3 } } });
  });
  browser.sent = (name) => browser.requests.filter((request) => request.name === name);
  return browser;
};

/** A tab of the browser: its own modules and store, the local storage shared with the other tabs. */
const openTab = async () => {
  vi.resetModules();
  const actions = await import("./actions");
  const { onLogout } = await import("./helpers/utils");
  const { downloadExport } = await import("./helpers/downloadExport");
  const { default: reducer } = await import("./reducer");
  const store = createStore(
    (state, action) => ({ core: reducer(state?.core, action) }),
    applyMiddleware(thunk, apiMiddleware),
  );
  await store.dispatch(actions.initialize());
  return {
    store,
    signIn: (username, password = "right") => store.dispatch(actions.login({ username, password })),
    signOut: () => onLogout(store.dispatch),
    search: () => store.dispatch(actions.graphql(QUERY, "ROLES")),
    save: () => store.dispatch(actions.graphqlMutation(SAVE, { input: { name: "Role", clientMutationLabel: "Save" } })),
    refresh: () => store.dispatch(actions.refreshAuthToken()),
    download: () => store.dispatch(downloadExport("f", "f.csv")),
    dispatch: (makeAction) => store.dispatch(makeAction(actions)),
    user: () => store.getState().core.user?.username,
    isStopped: () => store.getState().core.signedInUserChanged,
    dialogs: () => [store.getState().core.alert, store.getState().core.confirm].filter(Boolean),
  };
};

describe("a page whose user is no longer the one signed in", () => {
  let browser;

  beforeEach(() => {
    browser = makeBrowser();
    vi.stubGlobal("fetch", browser.fetch);
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  const openSignedInTab = async (username = "agent") => {
    const tab = await openTab();
    await tab.signIn(username);
    return tab;
  };

  it("sends nothing and asks to reload once another user signed in from another tab", async () => {
    const page = await openSignedInTab();
    const other = await openTab();
    await other.signOut();
    await other.signIn("admin");
    browser.requests.length = 0;

    const found = await page.search();
    const saved = await page.save();
    await page.refresh();
    page.download();

    expect(browser.requests).toEqual([]);
    expect(page.isStopped()).toBe(true);
    expect(found).toMatchObject({ error: true, notSent: true });
    expect(saved).toBeUndefined();
    expect(page.store.getState().core.mutations).toEqual([]);
    expect(page.dialogs()).toEqual([]);
    expect(page.user()).toBe("agent");
  });

  it("leaves the tab of the user who signed in working", async () => {
    await openSignedInTab();
    const other = await openTab();
    await other.signOut();
    await other.signIn("admin");

    await other.save();

    expect(browser.sent("createRole").map((request) => request.as)).toEqual(["admin"]);
    expect(other.isStopped()).toBe(false);
  });

  it("is stopped too when the other user signed in over the open session", async () => {
    const page = await openSignedInTab();
    window.history.pushState({}, "", "/login");
    const other = await openTab();
    await other.signIn("admin");
    window.history.pushState({}, "", "/");

    await page.save();

    expect(browser.sent("createRole")).toEqual([]);
    expect(page.isStopped()).toBe(true);
  });

  it("is stopped from the moment the sign-in form is sent", async () => {
    const page = await openSignedInTab();
    window.history.pushState({}, "", "/login");
    const other = await openTab();
    window.history.pushState({}, "", "/");
    const answer = browser.fetch.getMockImplementation();
    let save;
    browser.fetch.mockImplementationOnce(async (...args) => {
      const response = await answer(...args);
      save = page.save();
      return response;
    });

    await other.signIn("admin");
    await save;

    expect(browser.sent("createRole")).toEqual([]);
    expect(page.isStopped()).toBe(true);
  });

  it("continues when the sign-in of another tab is refused", async () => {
    const page = await openSignedInTab();
    window.history.pushState({}, "", "/login");
    const other = await openTab();
    await other.signIn("admin", "wrong");
    window.history.pushState({}, "", "/");

    await page.save();

    expect(browser.sent("createRole").map((request) => request.as)).toEqual(["agent"]);
    expect(page.isStopped()).toBe(false);
  });

  it("continues when the same user signed in again", async () => {
    const page = await openSignedInTab();
    const other = await openTab();
    await other.signOut();
    await page.search();
    expect(page.isStopped()).toBe(true);

    await other.signIn("agent");
    const found = await page.search();

    expect(found.payload.data.roles.totalCount).toBe(3);
    expect(page.isStopped()).toBe(false);
  });

  it("sends nothing once another tab signed out", async () => {
    const page = await openSignedInTab();
    const other = await openTab();
    await other.signOut();
    browser.requests.length = 0;

    await page.save();

    expect(browser.requests).toEqual([]);
    expect(page.isStopped()).toBe(true);
  });

  it("continues after a renewal of the sign-in token and of the CSRF token", async () => {
    const page = await openSignedInTab();
    const other = await openTab();
    await other.refresh();
    await other.dispatch(({ fetchCsrfToken }) => fetchCsrfToken());

    await page.save();

    expect(browser.sent("createRole").map((request) => request.as)).toEqual(["agent"]);
    expect(page.isStopped()).toBe(false);
  });

  it("is stopped when its session was opened by the cookie alone, without the sign-in form", async () => {
    browser.cookie = "agent";
    const page = await openTab();
    expect(page.user()).toBe("agent");
    const other = await openTab();
    await other.signOut();
    await other.signIn("admin");

    await page.save();

    expect(browser.sent("createRole")).toEqual([]);
    expect(page.isStopped()).toBe(true);
  });

  it("is stopped when another tab signed a user in while it was loading", async () => {
    browser.cookie = "agent";
    const other = await openTab();
    await other.signOut();
    browser.cookie = "agent";
    const answer = browser.fetch.getMockImplementation();
    browser.fetch.mockImplementationOnce(async (...args) => {
      const response = await answer(...args);
      await other.signIn("admin");
      return response;
    });
    const page = await openTab();
    expect(page.user()).toBe("agent");

    await page.save();
    await other.save();

    expect(browser.sent("createRole").map((request) => request.as)).toEqual(["admin"]);
    expect(page.isStopped()).toBe(true);
    expect(other.isStopped()).toBe(false);
  });

  it("leaves the session of a user another tab signed in while it was loading without one", async () => {
    const other = await openTab();
    const answer = browser.fetch.getMockImplementation();
    browser.fetch.mockImplementation(async (endpoint, init) => {
      const response = await answer(endpoint, init);
      if (init?.body?.includes("refreshToken")) await other.signIn("admin");
      return response;
    });
    browser.requests.length = 0;

    const page = await openTab();
    await other.save();

    expect(page.user()).toBeUndefined();
    expect(browser.sent("logout")).toEqual([]);
    expect(browser.sent("createRole").map(({ as, headers }) => [as, headers["X-CSRFToken"]])).toEqual([
      ["admin", "csrf-admin"],
    ]);
    expect(other.isStopped()).toBe(false);
  });

  it("is not stopped by its own sign-out and sign-in", async () => {
    const page = await openSignedInTab();
    await page.signOut();
    expect(page.isStopped()).toBe(false);
    await page.signIn("admin");

    await page.save();

    expect(browser.sent("createRole").map((request) => request.as)).toEqual(["admin"]);
    expect(page.isStopped()).toBe(false);
  });

  it("is not stopped while its user impersonates another", async () => {
    const page = await openSignedInTab();
    const answer = browser.fetch.getMockImplementation();
    browser.fetch.mockImplementationOnce(async (endpoint, init) => {
      await answer(endpoint, init);
      return json(USERS.admin);
    });
    await page.dispatch(({ impersonateUser }) => impersonateUser({ id: btoa("UserGQLType:id-admin") }));
    expect(page.user()).toBe("admin");

    await page.save();

    expect(browser.sent("createRole")).toHaveLength(1);
    expect(page.isStopped()).toBe(false);
  });

  it("signs out alone, leaving the session and the storage of the other user", async () => {
    const page = await openSignedInTab();
    const other = await openTab();
    await other.signOut();
    await other.signIn("admin");
    browser.requests.length = 0;

    await expect(page.signOut()).resolves.toBe(true);

    expect(browser.requests).toEqual([]);
    expect(page.user()).toBeUndefined();
    expect(page.isStopped()).toBe(false);
    await other.save();
    expect(browser.sent("createRole").map((request) => request.headers["X-CSRFToken"])).toEqual(["csrf-admin"]);
  });

  it("opens the reload prompt alone when its session ended during the request", async () => {
    const page = await openSignedInTab();
    const other = await openTab();
    const answer = browser.fetch.getMockImplementation();
    browser.fetch.mockImplementationOnce(async (...args) => {
      await other.signOut();
      return answer(...args);
    });

    await page.dispatch(({ graphqlWithVariables }) => graphqlWithVariables(QUERY, {}));

    expect(page.isStopped()).toBe(true);
    expect(page.dialogs()).toEqual([]);
  });

  it("does not send a refused request again once another user signed in during the CSRF renewal", async () => {
    const page = await openSignedInTab();
    const answer = browser.fetch.getMockImplementation();
    browser.fetch.mockImplementation(async (endpoint, init) => {
      const response = await answer(endpoint, init);
      if (init?.body?.includes("createRole")) {
        return json({
          errors: [
            { message: "CSRF token missing or incorrect.", path: ["createRole"], extensions: { code: "CSRF_FAILED" } },
          ],
          data: { createRole: null },
        });
      }
      if (init?.body?.includes("getCsrfToken")) window.localStorage.setItem(USER_KEY, JSON.stringify("id-admin"));
      return response;
    });
    window.localStorage.setItem("csrfToken", JSON.stringify("ended"));

    await page.save();

    expect(browser.sent("createRole")).toHaveLength(1);
    expect(page.isStopped()).toBe(true);
  });

  describe("whose session was replaced outside the frontend", () => {
    /** The session of `username` takes the place of the page's: it refuses the CSRF token of the page. */
    const signInOutside = (username) => {
      const answer = browser.fetch.getMockImplementation();
      browser.cookie = username;
      browser.fetch.mockImplementation(async (endpoint, init) => {
        const response = await answer(endpoint, init);
        const field = ["createRole", "roles"].find((name) => init?.body?.includes(name));
        if (!field || init.headers["X-CSRFToken"] === `csrf-${browser.cookie}`) return response;
        const refusal = { message: "CSRF token missing or incorrect.", path: [field] };
        return json({ errors: [{ ...refusal, extensions: { code: "CSRF_FAILED" } }], data: { [field]: null } });
      });
      browser.requests.length = 0;
    };

    it("asks to reload once the server refuses its save, and sends nothing more", async () => {
      const page = await openSignedInTab();
      signInOutside("admin");

      await page.save();

      expect(browser.requests.map(({ name }) => name)).toEqual(["createRole", "user {"]);
      expect(page.isStopped()).toBe(true);
      expect(page.dialogs()).toEqual([]);

      await page.save();
      await page.search();

      expect(browser.requests).toHaveLength(2);
    });

    it("asks to reload once the server refuses its search", async () => {
      const page = await openSignedInTab();
      signInOutside("admin");

      await page.search();

      expect(page.isStopped()).toBe(true);
      expect(page.dialogs()).toEqual([]);
    });

    it("stops the other pages of the same user, and runs as the new user once reloaded", async () => {
      const page = await openSignedInTab();
      const second = await openTab();
      signInOutside("admin");
      await page.search();
      browser.requests.length = 0;

      await second.save();
      expect(browser.requests).toEqual([]);
      expect(second.isStopped()).toBe(true);

      const reloaded = await openTab();
      await reloaded.save();

      expect(reloaded.user()).toBe("admin");
      expect(reloaded.isStopped()).toBe(false);
      expect(browser.sent("createRole").at(-1)).toMatchObject({
        as: "admin",
        headers: { "X-CSRFToken": "csrf-admin" },
      });
    });

    it("signs out alone, leaving the session of the new user", async () => {
      const page = await openSignedInTab();
      signInOutside("admin");
      await page.search();

      await page.signOut();

      expect(browser.sent("logout")).toEqual([]);
      expect(page.user()).toBeUndefined();
    });

    it("leaves the record of a user another tab signed in meanwhile", async () => {
      const page = await openSignedInTab();
      signInOutside("admin");
      const answer = browser.fetch.getMockImplementation();
      browser.fetch.mockImplementation(async (endpoint, init) => {
        const response = await answer(endpoint, init);
        if (init?.body?.includes("user {")) window.localStorage.setItem(USER_KEY, JSON.stringify("id-third"));
        return response;
      });

      await page.search();

      expect(JSON.parse(window.localStorage.getItem(USER_KEY))).toBe("id-third");
      expect(page.isStopped()).toBe(true);
    });

    it("does not take the user it impersonates for the one signed in", async () => {
      const page = await openSignedInTab();
      vi.spyOn(console, "error").mockImplementation(() => {});
      browser.fetch.mockImplementationOnce(async () => json({}, 500));
      await page.dispatch(({ impersonateUser }) => impersonateUser({ id: btoa("UserGQLType:id-admin") }));
      expect(page.user()).toBe("agent");
      signInOutside("admin");

      await page.search();

      expect(browser.sent("user {")).toHaveLength(1);
      expect(page.isStopped()).toBe(false);
    });
  });

  it("is not stopped in a browser that stores nothing", async () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const page = await openSignedInTab();

    await page.save();

    expect(browser.sent("createRole")).toHaveLength(1);
    expect(page.isStopped()).toBe(false);
  });
});
