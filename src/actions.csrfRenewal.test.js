import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiMiddleware } from "redux-api-middleware";
import { applyMiddleware, createStore } from "redux";

import { fetchWithCsrfToken, graphql, graphqlMutation, graphqlWithVariables } from "./actions";
import { setPageUser, SIGNED_IN_USER_KEY } from "./helpers/signedInUser";
import { getLocalStorage, setLocalStorage } from "./helpers/useLocalStorage";
import reducer from "./reducer";

const thunk =
  ({ dispatch, getState }) =>
  (next) =>
  (action) =>
    typeof action === "function" ? action(dispatch, getState) : next(action);

const PAGE_USER = "agent";
const QUERY = "{ mutationLogs { totalCount } }";
const MUTATION = `
  mutation ($input: CreateRoleMutationInput!) {
    createRole(input: $input) { internalId success }
  }
`;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const refusal = (path) => ({
  message: "CSRF token missing or incorrect.",
  path,
  extensions: { code: "CSRF_FAILED" },
});

const REST_URL = "/api/some_module/upload/";
const REST_REFUSAL = { detail: "CSRF Failed: CSRF token missing or incorrect." };

/**
 * A backend whose session holds one CSRF token, replaced by each getCsrfToken. It refuses a
 * query or a mutation that carries another token, on the root field and before running it, and
 * a REST request with a 403.
 */
const makeServer = ({ issues = true, accepts = true, authorization } = {}) => {
  const server = { sessionToken: null, user: PAGE_USER, requests: [], ran: [] };
  const signedIn = (headers) => authorization === undefined || headers.Authorization === authorization;

  server.fetch = vi.fn(async (endpoint, { body, headers }) => {
    if (endpoint === REST_URL) {
      server.requests.push({ name: "rest", headers, body });
      if (!accepts || headers["X-CSRFToken"] !== server.sessionToken) return json(REST_REFUSAL, 403);
      server.ran.push("rest");
      return json({ success: true });
    }
    const { query } = JSON.parse(body);
    const name = ["getCsrfToken", "mutationLogs", "createRole", "user"].find((field) => query.includes(field));
    server.requests.push({ name, headers });
    if (!signedIn(headers)) return json({ errors: [{ message: "unauthenticated" }] }, 401);
    if (name === "user") return json({ data: { user: server.user && { username: server.user } } });
    if (name === "getCsrfToken") {
      if (!issues) return json({ errors: [{ message: "unauthenticated" }] }, 401);
      server.sessionToken = `renewed-${server.sent("getCsrfToken").length}`;
      return json({ data: { getCsrfToken: { csrfToken: server.sessionToken } } });
    }
    if (!accepts || headers["X-CSRFToken"] !== server.sessionToken) {
      return json({ errors: [refusal([name])], data: { [name]: null } });
    }
    server.ran.push(name);
    return json({
      data:
        name === "createRole"
          ? { createRole: { internalId: "1", success: true } }
          : { mutationLogs: { totalCount: 3 } },
    });
  });
  server.sent = (name) => server.requests.filter((request) => request.name === name);
  return server;
};

const setup = (options) => {
  const server = makeServer(options);
  vi.stubGlobal("fetch", server.fetch);
  const actions = [];
  const record = () => (next) => (action) => {
    actions.push(action);
    return next(action);
  };
  const store = createStore(
    (state, action) => ({ core: reducer(state?.core, action) }),
    applyMiddleware(thunk, apiMiddleware, record),
  );
  store.dispatch({ type: "CORE_USERS_CURRENT_USER_RESP", payload: { username: PAGE_USER } });
  return { server, store, actions };
};

const dialogOf = (store) => store.getState().core.confirm?.title;

describe("a request refused for its CSRF token", () => {
  beforeEach(() => {
    setLocalStorage("csrfToken", "ended-session-token");
  });

  afterEach(() => {
    document.cookie = "csrftoken=; expires=Thu, 01 Jan 1970 00:00:00 GMT";
  });

  it("is sent once more with a new token, which is stored", async () => {
    const { server, store, actions } = setup();

    const response = await store.dispatch(graphql(QUERY, "LOGS"));

    expect(response.payload.data.mutationLogs.totalCount).toBe(3);
    expect(server.sent("mutationLogs").map((r) => r.headers["X-CSRFToken"])).toEqual([
      "ended-session-token",
      "renewed-1",
    ]);
    expect(server.sent("getCsrfToken")).toHaveLength(1);
    expect(getLocalStorage("csrfToken")).toBe("renewed-1");
    expect(dialogOf(store)).toBeUndefined();
    // The refused attempt never reaches a reducer.
    expect(actions.filter((a) => a.type === "LOGS_REQ")).toHaveLength(1);
    expect(actions.filter((a) => a.type === "LOGS_RESP").map((a) => a.payload.errors)).toEqual([undefined]);
  });

  it("is sent once more when the refused token came from the csrftoken cookie", async () => {
    window.localStorage.clear();
    document.cookie = "csrftoken=other-app-token";
    const { server, store } = setup();

    await store.dispatch(graphql(QUERY));

    expect(server.sent("mutationLogs").map((r) => r.headers["X-CSRFToken"])).toEqual(["other-app-token", "renewed-1"]);
    expect(getLocalStorage("csrfToken")).toBe("renewed-1");
  });

  it("opens the session-expired dialog when the second attempt is refused too, without a third", async () => {
    const { server, store } = setup({ accepts: false });

    await store.dispatch(graphql(QUERY));

    expect(server.sent("mutationLogs")).toHaveLength(2);
    expect(server.sent("getCsrfToken")).toHaveLength(1);
    expect(dialogOf(store)).toBe("Session Expired");
  });

  it("is not sent again and opens the session-expired dialog when the server issues no token", async () => {
    const { server, store } = setup({ issues: false });

    const response = await store.dispatch(graphql(QUERY));

    expect(server.sent("mutationLogs")).toHaveLength(1);
    expect(server.sent("getCsrfToken")).toHaveLength(1);
    expect(response.payload.errors[0].message).toContain("CSRF token missing or incorrect");
    expect(dialogOf(store)).toBe("Session Expired");
  });

  it("is not sent again and opens the session-expired dialog when the token request fails on the network", async () => {
    const { server, store } = setup();
    const answer = server.fetch.getMockImplementation();
    server.fetch.mockImplementation((endpoint, init) =>
      init.body.includes("getCsrfToken") ? Promise.reject(new TypeError("Failed to fetch")) : answer(endpoint, init),
    );

    await store.dispatch(graphql(QUERY));

    expect(server.sent("mutationLogs")).toHaveLength(1);
    expect(dialogOf(store)).toBe("Session Expired");
  });

  it.each([
    ["another user is signed in", "admin"],
    ["nobody is signed in", null],
  ])("is not sent again, now or at the next attempt, when %s", async (_, user) => {
    const { server, store } = setup();
    server.user = user;

    await store.dispatch(graphqlMutation(MUTATION, { input: { name: "Role" } }));
    await store.dispatch(graphqlMutation(MUTATION, { input: { name: "Role" } }));

    expect(server.ran).toEqual([]);
    expect(server.sent("createRole")).toHaveLength(2);
    expect(server.sent("getCsrfToken")).toHaveLength(0);
    expect(getLocalStorage("csrfToken")).toBe("ended-session-token");
    expect(dialogOf(store)).toBe("Session Expired");
  });

  it("is not sent again with the token another user stored from another tab", async () => {
    const { server, store } = setup();
    const answer = server.fetch.getMockImplementation();
    server.fetch.mockImplementationOnce(async (...args) => {
      const refused = await answer(...args);
      server.user = "admin";
      server.sessionToken = "admin-token";
      setLocalStorage("csrfToken", "admin-token");
      return refused;
    });

    await store.dispatch(graphqlMutation(MUTATION, { input: { name: "Role" } }));

    expect(server.ran).toEqual([]);
    expect(server.sent("createRole")).toHaveLength(1);
    expect(dialogOf(store)).toBe("Session Expired");
  });

  it("is not sent again when the server does not say who is signed in", async () => {
    const { server, store } = setup();
    const answer = server.fetch.getMockImplementation();
    server.fetch.mockImplementation((endpoint, init) =>
      init.body.includes("user {") ? Promise.reject(new TypeError("Failed to fetch")) : answer(endpoint, init),
    );

    await store.dispatch(graphql(QUERY));

    expect(server.sent("mutationLogs")).toHaveLength(1);
    expect(server.sent("getCsrfToken")).toHaveLength(0);
    expect(dialogOf(store)).toBe("Session Expired");
  });

  it("shares one new token with the requests refused at the same time", async () => {
    const { server, store } = setup();

    const responses = await Promise.all([1, 2, 3].map(() => store.dispatch(graphql(QUERY))));

    expect(server.sent("getCsrfToken")).toHaveLength(1);
    expect(server.sent("mutationLogs")).toHaveLength(6);
    expect(responses.map((r) => r.payload.data.mutationLogs.totalCount)).toEqual([3, 3, 3]);
    expect(dialogOf(store)).toBeUndefined();
  });

  it("takes the token already renewed when its refusal arrives after the renewal", async () => {
    const { server, store } = setup();
    const answer = server.fetch.getMockImplementation();
    let release;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    server.fetch.mockImplementationOnce(async (...args) => {
      const refused = await answer(...args);
      await held;
      return refused;
    });

    const slow = store.dispatch(graphql(QUERY));
    await store.dispatch(graphql(QUERY));
    release();
    const response = await slow;

    expect(response.payload.data.mutationLogs.totalCount).toBe(3);
    expect(server.sent("getCsrfToken")).toHaveLength(1);
    expect(dialogOf(store)).toBeUndefined();
  });

  it("asks for a token again when a later session ends", async () => {
    const { server, store } = setup();
    await store.dispatch(graphql(QUERY));
    server.sessionToken = null;

    const response = await store.dispatch(graphql(QUERY));

    expect(response.payload.data.mutationLogs.totalCount).toBe(3);
    expect(getLocalStorage("csrfToken")).toBe("renewed-2");
  });

  it.each([
    ["the sign-in token travels in the Authorization header", "Bearer signed-in"],
    ["the sign-in token travels in the cookie only", undefined],
  ])("keeps its identification when %s", async (_, authorization) => {
    const { server, store } = setup({ authorization });
    const headers = authorization ? { Authorization: authorization } : {};

    const response = await store.dispatch(graphqlWithVariables(QUERY, {}, "LOGS", {}, headers));

    expect(response.payload.data.mutationLogs.totalCount).toBe(3);
    expect(server.requests.map((r) => [r.name, r.headers.Authorization])).toEqual([
      ["mutationLogs", authorization],
      ["user", authorization],
      ["getCsrfToken", authorization],
      ["mutationLogs", authorization],
    ]);
  });

  it("leaves a 401 to the session-expired dialog", async () => {
    const { server, store } = setup({ authorization: "Bearer signed-in" });

    await store.dispatch(graphql(QUERY));

    expect(server.requests.map((r) => r.name)).toEqual(["mutationLogs"]);
    expect(dialogOf(store)).toBe("Session Expired");
  });

  it("leaves a silent request to its caller", async () => {
    const { server, store } = setup();

    await store.dispatch(graphqlWithVariables(QUERY, {}, "LOGS", {}, {}, { silent: true }));

    expect(server.requests.map((r) => r.name)).toEqual(["mutationLogs"]);
    expect(dialogOf(store)).toBeUndefined();
  });

  it("runs a mutation once and journals it once, as succeeded", async () => {
    const { server, store } = setup();

    await store.dispatch(graphqlMutation(MUTATION, { input: { name: "Role", clientMutationLabel: "Create role" } }));

    expect(server.sent("createRole")).toHaveLength(2);
    expect(server.ran).toEqual(["createRole"]);
    const { mutations } = store.getState().core;
    expect(mutations.map((m) => [m.clientMutationLabel, m.status])).toEqual([["Create role", 2]]);
    expect(dialogOf(store)).toBeUndefined();
  });

  it.each([
    [
      "another field of the request ran",
      { data: { setPassword: { success: true }, createRole: null }, errors: [refusal(["createRole"])] },
    ],
    [
      "the refusal is on a field read from its result",
      { data: { createRole: { roles: null } }, errors: [refusal(["createRole", "roles"])] },
    ],
    [
      "another field of the request failed for another reason",
      {
        data: { setPassword: null, createRole: null },
        errors: [{ message: "boom", path: ["setPassword"] }, refusal(["createRole"])],
      },
    ],
    ["the answer does not say which field was refused", { errors: [refusal(undefined)] }],
  ])("does not send a mutation again when %s", async (_, answer) => {
    const { server, store } = setup();
    server.fetch.mockImplementation(async () => json(answer));

    await store.dispatch(graphql(MUTATION));

    expect(server.fetch).toHaveBeenCalledTimes(1);
    expect(dialogOf(store)).toBe("Session Expired");
  });
});

describe("a REST request sent with fetchWithCsrfToken", () => {
  const body = new FormData();
  body.append("file", new Blob(["a,b"]), "households.csv");
  const send = (store) => store.dispatch(fetchWithCsrfToken(REST_URL, { method: "POST", body }));
  const sentTokens = (server) => server.sent("rest").map((r) => r.headers["X-CSRFToken"]);

  beforeEach(() => {
    setLocalStorage("csrfToken", "ended-session-token");
  });

  afterEach(() => {
    setPageUser(null);
    document.cookie = "csrftoken=; expires=Thu, 01 Jan 1970 00:00:00 GMT";
  });

  it("carries the stored token and is sent once when the server accepts it", async () => {
    const { server, store } = setup();
    server.sessionToken = "ended-session-token";

    const response = await send(store);

    expect(await response.json()).toEqual({ success: true });
    expect(server.requests).toHaveLength(1);
    expect(sentTokens(server)).toEqual(["ended-session-token"]);
  });

  it("carries the token of the csrftoken cookie when none is stored", async () => {
    window.localStorage.clear();
    document.cookie = "csrftoken=cookie-token";
    const { server, store } = setup();
    server.sessionToken = "cookie-token";

    await send(store);

    expect(sentTokens(server)).toEqual(["cookie-token"]);
  });

  it("is sent once more with a new token, and runs once", async () => {
    const { server, store } = setup();

    const response = await send(store);

    expect(response.status).toBe(200);
    expect(sentTokens(server)).toEqual(["ended-session-token", "renewed-1"]);
    expect(server.sent("rest").map((r) => r.body)).toEqual([body, body]);
    expect(server.sent("getCsrfToken")).toHaveLength(1);
    expect(getLocalStorage("csrfToken")).toBe("renewed-1");
    expect(server.ran).toEqual(["rest"]);
    expect(dialogOf(store)).toBeUndefined();
  });

  it("is sent once more with the token another tab has stored since", async () => {
    const { server, store } = setup();
    const answer = server.fetch.getMockImplementation();
    server.fetch.mockImplementationOnce(async (...args) => {
      const refused = await answer(...args);
      server.sessionToken = "other-tab-token";
      setLocalStorage("csrfToken", "other-tab-token");
      return refused;
    });

    const response = await send(store);

    expect(response.status).toBe(200);
    expect(sentTokens(server)).toEqual(["ended-session-token", "other-tab-token"]);
    expect(server.sent("getCsrfToken")).toHaveLength(0);
  });

  it("resolves the second refusal, without a third attempt", async () => {
    const { server, store } = setup({ accepts: false });

    const response = await send(store);

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual(REST_REFUSAL);
    expect(server.sent("rest")).toHaveLength(2);
    expect(server.sent("getCsrfToken")).toHaveLength(1);
  });

  it("resolves the refusal when the server issues no new token", async () => {
    const { server, store } = setup({ issues: false });

    const response = await send(store);

    expect(response.status).toBe(403);
    expect(server.sent("rest")).toHaveLength(1);
  });

  it.each([
    ["a missing right", 403, JSON.stringify({ detail: "You do not have permission to perform this action." })],
    ["a refusal of the view", 403, JSON.stringify({ success: false, error: "unauthorized" })],
    ["a page that is not JSON", 403, "<html>403 Forbidden</html>"],
    ["an answer that only mentions the token", 400, JSON.stringify(REST_REFUSAL)],
    ["a sign-in that has ended", 401, JSON.stringify({ detail: "INCORRECT_CREDENTIALS" })],
  ])("resolves %s as it came, sent once", async (_, status, text) => {
    const { server, store } = setup();
    server.fetch.mockImplementation(async () => new Response(text, { status }));

    const response = await send(store);

    expect(response.status).toBe(status);
    expect(await response.text()).toBe(text);
    expect(server.fetch).toHaveBeenCalledTimes(1);
  });

  it("sends nothing and resolves null once the signed-in user has changed", async () => {
    setPageUser("1");
    setLocalStorage(SIGNED_IN_USER_KEY, "2");
    const { server, store } = setup();

    expect(await send(store)).toBeNull();

    expect(server.fetch).not.toHaveBeenCalled();
    expect(store.getState().core.signedInUserChanged).toBe(true);
  });

  it("is not sent again, and resolves null, when another user signs in before the second attempt", async () => {
    setPageUser("1");
    const { server, store } = setup();
    const answer = server.fetch.getMockImplementation();
    server.fetch.mockImplementationOnce(async (...args) => {
      const refused = await answer(...args);
      server.user = "admin";
      setLocalStorage(SIGNED_IN_USER_KEY, "2");
      return refused;
    });

    expect(await send(store)).toBeNull();

    expect(server.sent("rest")).toHaveLength(1);
    expect(server.sent("getCsrfToken")).toHaveLength(0);
    expect(getLocalStorage("csrfToken")).toBe("ended-session-token");
    expect(store.getState().core.signedInUserChanged).toBe(true);
  });

  it("is not sent again when another user signs in while the new token is asked for", async () => {
    setPageUser("1");
    const { server, store } = setup();
    const answer = server.fetch.getMockImplementation();
    server.fetch.mockImplementation(async (endpoint, init) => {
      const response = await answer(endpoint, init);
      if (endpoint !== REST_URL && init.body.includes("getCsrfToken")) setLocalStorage(SIGNED_IN_USER_KEY, "2");
      return response;
    });

    expect(await send(store)).toBeNull();

    expect(server.sent("getCsrfToken")).toHaveLength(1);
    expect(server.sent("rest")).toHaveLength(1);
    expect(server.ran).toEqual([]);
    expect(store.getState().core.signedInUserChanged).toBe(true);
  });

  it.each([
    ["another host", "https://elsewhere.test/api/some_module/upload/"],
    ["another host, written without a scheme", "//elsewhere.test/api/some_module/upload/"],
    ["another application of this host", "/other_application/upload/"],
    ["a path that leaves the API", "/api/../other_application/upload/"],
  ])("is refused for %s, which receives nothing", async (_, url) => {
    const { server, store } = setup();

    await expect(store.dispatch(fetchWithCsrfToken(url, { method: "POST", body }))).rejects.toThrow(TypeError);

    expect(server.fetch).not.toHaveBeenCalled();
  });

  it("takes the address of the API written in full", async () => {
    const { server, store } = setup();
    server.fetch.mockImplementation(async () => json({ success: true }));
    const url = `${window.location.origin}/api/some_module/upload/`;

    const response = await store.dispatch(fetchWithCsrfToken(url, { method: "POST", body }));

    expect(response.status).toBe(200);
    expect(server.fetch).toHaveBeenCalledTimes(1);
  });

  it("follows no redirect to another site, on either attempt", async () => {
    const { server, store } = setup();

    await store.dispatch(fetchWithCsrfToken(REST_URL, { method: "POST", body, mode: "cors" }));

    const modes = server.fetch.mock.calls.filter(([url]) => url === REST_URL).map(([, init]) => init.mode);
    expect(modes).toEqual(["same-origin", "same-origin"]);
  });

  it("asks who is signed in with the impersonation of the page, which the request itself does not carry", async () => {
    const { server, store } = setup();
    store.dispatch({ type: "CORE_IMPERSONATE_USER", payload: { id: "7" } });

    await send(store);

    expect(server.requests.map((r) => [r.name, r.headers["X-Impersonate-User"]])).toEqual([
      ["rest", undefined],
      ["user", "7"],
      ["getCsrfToken", "7"],
      ["rest", undefined],
    ]);
  });
});
