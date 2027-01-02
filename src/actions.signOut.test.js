import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiMiddleware } from "redux-api-middleware";
import { applyMiddleware, createStore } from "redux";

const thunk =
  ({ dispatch, getState }) =>
  (next) =>
  (action) =>
    typeof action === "function" ? action(dispatch, getState) : next(action);

const SAVE = `
  mutation ($input: CreateRoleMutationInput!) {
    createRole(input: $input) { internalId success }
  }
`;
const USERS = { agent: { id: "id-agent", username: "agent" }, admin: { id: "id-admin", username: "admin" } };

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const refusal = (field) =>
  json({
    errors: [{ message: "CSRF token missing or incorrect.", path: [field], extensions: { code: "CSRF_FAILED" } }],
    data: { [field]: null },
  });

/**
 * A backend and the cookies of the browser: the users named by the access and refresh cookies, and the CSRF token
 * of the server session, null once that session has ended. At this address a sign-out that carries a cookie needs
 * the token, as a renewal of the access token does everywhere. `onRefusal` runs as a request is refused, and
 * `onToken` once a new token is issued.
 */
const makeBackend = () => {
  const backend = { access: null, refresh: null, token: null, reachable: true, refuses: false, requests: [] };
  let issued = 0;
  backend.fetch = vi.fn(async (endpoint, { body, headers = {} } = {}) => {
    const { query, variables } = body ? JSON.parse(body) : {};
    const name = query
      ? ["tokenAuth", "getCsrfToken", "refreshToken", "logout", "createRole", "user"].find((field) =>
          query.includes(field),
        )
      : "current_user";
    backend.requests.push({ name, token: headers["X-CSRFToken"] });
    if (!backend.reachable) throw new TypeError("Failed to fetch");

    const proven = !backend.refuses && Boolean(backend.token) && headers["X-CSRFToken"] === backend.token;
    const refuse = () => {
      backend.onRefusal?.();
      return refusal(name);
    };
    if (name === "tokenAuth") {
      backend.access = backend.refresh = variables.username;
      backend.token = null;
      return json({ data: { tokenAuth: { refreshExpiresIn: 1 } } });
    }
    if (name === "logout") {
      if ((backend.access || backend.refresh) && !proven) return refuse();
      backend.access = backend.refresh = backend.token = null;
      return json({ data: { logout: { success: true } } });
    }
    if (name === "refreshToken") {
      if (!proven) return refuse();
      backend.access = backend.refresh;
      return json({ data: { refreshToken: { refreshExpiresIn: 1 } } });
    }
    if (!backend.access) return json({ errors: [{ message: "unauthenticated" }] }, 401);
    if (name === "getCsrfToken") {
      const csrfToken = `token-${++issued}`;
      backend.token = csrfToken;
      backend.onToken?.();
      return json({ data: { getCsrfToken: { csrfToken } } });
    }
    if (name === "current_user") return json(USERS[backend.access]);
    if (name === "user") {
      const { id, username } = USERS[backend.access];
      return json({ data: { user: { id: btoa(`UserGQLType:${id}`), username } } });
    }
    if (!proven) return refuse();
    return json({ data: { createRole: { internalId: "1", success: true } } });
  });
  backend.sent = (name) => backend.requests.filter((request) => request.name === name);
  return backend;
};

/** A page of the site: its own modules and store; the local storage and the cookies are those of the browser. */
const loadPage = async (path = "/front/") => {
  vi.resetModules();
  window.history.pushState({}, "", path);
  const actions = await import("./actions");
  const utils = await import("./helpers/utils");
  const { default: reducer } = await import("./reducer");
  const store = createStore(
    (state, action) => ({ core: reducer(state?.core, action) }),
    applyMiddleware(thunk, apiMiddleware),
  );
  await store.dispatch(actions.initialize());
  return {
    store,
    signIn: (username) => store.dispatch(actions.login({ username, password: "right" })),
    signOut: () => utils.onLogout(store.dispatch),
    // What the logout address runs when the application boots on it.
    openLogoutAddress: () => {
      window.history.pushState({}, "", "/front/logout");
      return utils.redirectToLogin();
    },
    save: () => store.dispatch(actions.graphqlMutation(SAVE, { input: { name: "Role" } })),
    user: () => store.getState().core.user?.username,
  };
};

const stored = (key) => JSON.parse(window.localStorage.getItem(key));
const store = (key, value) => window.localStorage.setItem(key, JSON.stringify(value));

describe("signing out where the server asks for the CSRF token", () => {
  let backend;

  beforeEach(() => {
    backend = makeBackend();
    vi.stubGlobal("fetch", backend.fetch);
  });

  afterEach(() => {
    window.localStorage.clear();
    window.history.pushState({}, "", "/");
  });

  const signedInPage = async () => {
    const page = await loadPage("/front/login");
    await page.signIn("agent");
    window.history.pushState({}, "", "/front/");
    backend.requests.length = 0;
    return page;
  };

  const waysOut = [
    ["the menu", (page) => page.signOut()],
    ["the logout address", (page) => page.openLogoutAddress()],
  ];

  describe.each(waysOut)("by %s", (_, signOut) => {
    it.each([
      ["with a live session", () => {}, 1],
      ["once the session has ended", () => (backend.token = null), 2],
      ["with no token stored", () => window.localStorage.removeItem("csrfToken"), 2],
      ["with a token out of date", () => store("csrfToken", "old-token"), 2],
      ["once the access token has expired", () => (backend.access = null), 1],
    ])("ends the session %s, and a reload does not open the account", async (__, arrange, attempts) => {
      const page = await signedInPage();
      arrange();

      await signOut(page);

      expect([backend.access, backend.refresh]).toEqual([null, null]);
      expect(backend.sent("logout")).toHaveLength(attempts);
      expect((await loadPage()).user()).toBeUndefined();
    });

    it("stops after a second refusal", async () => {
      const page = await signedInPage();
      backend.refuses = true;

      await signOut(page);

      expect(backend.sent("logout")).toHaveLength(2);
      expect(backend.sent("getCsrfToken")).toHaveLength(1);
    });

    it("leaves the session of a user who signs in from another tab as the request is refused", async () => {
      const page = await signedInPage();
      backend.token = null;
      backend.onRefusal = () => {
        backend.access = backend.refresh = "admin";
        backend.token = "admin-token";
        store("signedInUser", "id-admin");
        store("csrfToken", "admin-token");
      };

      await signOut(page);

      expect([backend.access, backend.refresh, backend.token]).toEqual(["admin", "admin", "admin-token"]);
      expect(backend.sent("logout")).toHaveLength(1);
      expect(stored("signedInUser")).toBe("id-admin");
      expect(stored("csrfToken")).toBe("admin-token");
    });

    it("leaves the session of a user who signs in from another tab while the new token is asked for", async () => {
      const page = await signedInPage();
      backend.token = null;
      backend.onToken = () => {
        backend.access = backend.refresh = "admin";
        backend.token = "admin-token";
        store("signedInUser", "id-admin");
      };

      await signOut(page);

      expect([backend.access, backend.refresh, backend.token]).toEqual(["admin", "admin", "admin-token"]);
      expect(backend.sent("logout")).toHaveLength(1);
      expect(stored("signedInUser")).toBe("id-admin");
    });

    it("lets the user sign in again", async () => {
      const page = await signedInPage();
      backend.token = null;
      await signOut(page);

      const next = await loadPage("/front/login");
      await next.signIn("agent");
      window.history.pushState({}, "", "/front/");

      await next.save();

      expect(next.user()).toBe("agent");
      expect(backend.sent("createRole").map((request) => request.token)).toEqual([backend.token]);
    });
  });

  describe("by the menu", () => {
    it("reports the sign-out the server confirmed", async () => {
      const page = await signedInPage();
      backend.token = null;

      expect(await page.signOut()).toBe(true);
    });

    it("reports nothing to warn about when another user signed in meanwhile", async () => {
      const page = await signedInPage();
      backend.token = null;
      backend.onRefusal = () => {
        backend.access = backend.refresh = "admin";
        store("signedInUser", "id-admin");
      };

      expect(await page.signOut()).toBe(true);
      expect(page.user()).toBeUndefined();
    });

    it("reports a sign-out the server refused", async () => {
      const page = await signedInPage();
      backend.refuses = true;

      expect(await page.signOut()).toBe(false);
    });

    it("reports a sign-out when the server cannot be reached", async () => {
      const page = await signedInPage();
      backend.reachable = false;

      expect(await page.signOut()).toBe(false);

      expect(backend.sent("logout")).toHaveLength(1);
      expect(backend.refresh).toBe("agent");
    });

    it("succeeds after another tab has ended the session", async () => {
      const page = await signedInPage();
      backend.token = null;
      const other = await loadPage();
      await other.signOut();
      backend.requests.length = 0;

      expect(await page.signOut()).toBe(true);

      expect(backend.sent("logout")).toHaveLength(1);
      expect(backend.sent("getCsrfToken")).toHaveLength(0);
    });

    it("reports a refusal once the session has ended and the access token has expired", async () => {
      const page = await signedInPage();
      backend.token = backend.access = null;

      expect(await page.signOut()).toBe(false);

      expect(backend.sent("logout")).toHaveLength(1);
      expect((await loadPage()).user()).toBeUndefined();
    });
  });

  describe("when a page finds its session already failed", () => {
    it("sends one sign-out and asks for no token", async () => {
      await signedInPage();
      backend.token = backend.access = null;

      await loadPage();

      expect(backend.sent("logout")).toHaveLength(1);
      expect(backend.sent("getCsrfToken")).toHaveLength(0);
    });
  });
});
