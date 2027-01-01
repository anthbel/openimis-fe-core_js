import React from "react";
import { afterEach, describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { Provider } from "react-redux";
import { ApiError, RSAA } from "redux-api-middleware";
import { applyMiddleware, createStore } from "redux";

import { enrichMutationOperation, useGraphqlMutation, useGraphqlQuery } from "./hooks";
import reducer from "../reducer";
import { SIGNED_IN_USER_KEY, setPageUser } from "./signedInUser";

/** redux-thunk is an assembly dependency; the two lines it contributes are cheaper to inline. */
const thunk =
  ({ dispatch, getState }) =>
  (next) =>
  (action) =>
    typeof action === "function" ? action(dispatch, getState) : next(action);

/**
 * Stands in for redux-api-middleware. `answer` returns either a GraphQL body, answered with
 * the success type, or an ApiError, answered with the failure type the way the real one does
 * for a non-2xx response.
 */
const apiMock = (answer, queries) => () => (next) => (action) => {
  const rsaa = action[RSAA];
  if (!rsaa) return next(action);
  const { query, variables } = JSON.parse(rsaa.body);
  queries.push({ query, variables });
  const [req, resp, err] = rsaa.types;
  next({ type: req.type ?? req, meta: req.meta });
  const body = answer(query, variables);
  const result =
    body instanceof ApiError
      ? { type: err.type ?? err, payload: body, error: true, meta: err.meta }
      : { type: resp.type ?? resp, payload: body, meta: resp.meta };
  next(result);
  return Promise.resolve(result);
};

const setup = (answer) => {
  const queries = [];
  const store = createStore(
    (state, action) => ({ core: reducer(state?.core, action) }),
    applyMiddleware(thunk, apiMock(answer, queries)),
  );
  const wrapper = ({ children }) => <Provider store={store}>{children}</Provider>;
  return { store, queries, wrapper };
};

/** What graphene answers when an operation selects a field its payload type does not have. */
const unknownField = (field, type) =>
  new ApiError(400, "Bad Request", {
    errors: [{ message: `Cannot query field "${field}" on type "${type}".` }],
  });

// The password mutations extend graphene's ClientIDMutation, not OpenIMISMutation: their
// payload has clientMutationId, success and error, and nothing else.
const CHANGE_PASSWORD = `
    mutation changePassword ($input: ChangePasswordMutationInput!) {
      changePassword(input: $input) {
        clientMutationId
        success
        error
      }
    }
  `;

const CREATE_PRODUCT = `
    mutation ($input: CreateProductMutationInput!) {
      createProduct(input: $input) {
        internalId
        clientMutationId
      }
    }
  `;

describe("enrichMutationOperation", () => {
  it("leaves an operation that selects no internalId unchanged", () => {
    const operation =
      "mutation ($input: X) { changePassword(input: $input) { clientMutationId success error } }";

    expect(enrichMutationOperation(operation)).toBe(operation);
  });

  it("still enriches an operation that selects internalId", () => {
    const enriched = enrichMutationOperation(CREATE_PRODUCT);

    for (const field of ["internalId", "status", "success", "error", "message", "metadata"]) {
      expect(enriched, `${field} is selected`).toMatch(new RegExp(`\\b${field}\\b`));
    }
    expect(enriched.match(/\binternalId\b/g)).toHaveLength(1);
  });
});

describe("useGraphqlMutation", () => {
  it("sends a ClientIDMutation as written and resolves with its payload", async () => {
    const { queries, wrapper } = setup((query, variables) =>
      /\b(internalId|status|message|metadata)\b/.test(query)
        ? unknownField("internalId", "ChangePasswordMutationPayload")
        : { data: { changePassword: { clientMutationId: variables.input.clientMutationId, success: true, error: null } } },
    );
    const { result } = renderHook(() => useGraphqlMutation(CHANGE_PASSWORD, { wait: false }), { wrapper });

    let data;
    await act(async () => {
      data = await result.current.mutate({ oldPassword: "old", newPassword: "new" });
    });

    expect(queries[0].query).not.toMatch(/\binternalId\b/);
    expect(data?.changePassword?.success).toBe(true);
  });

  it("rejects when the server refuses a mutation that selects no internalId", async () => {
    const { wrapper } = setup(() => unknownField("noSuchField", "ChangePasswordMutationPayload"));
    const { result } = renderHook(() => useGraphqlMutation(CHANGE_PASSWORD, { wait: false }), { wrapper });

    let outcome;
    await act(async () => {
      outcome = await result.current.mutate({ oldPassword: "old", newPassword: "new" }).then(
        (value) => ({ resolved: value }),
        (error) => ({ rejected: error }),
      );
    });

    expect(outcome).not.toHaveProperty("resolved");
    expect(outcome.rejected).toBeInstanceOf(Error);
    expect(result.current.error).toBe(outcome.rejected);
  });

  it("still resolves a refused OpenIMISMutation, which its callers do not catch", async () => {
    // Payer, Product and Tools await mutate() without a catch and then close their dialog;
    // the journal already shows the refusal.
    const { wrapper } = setup(() => unknownField("noSuchField", "CreateProductMutationPayload"));
    const { result } = renderHook(() => useGraphqlMutation(CREATE_PRODUCT), { wrapper });

    let outcome;
    await act(async () => {
      outcome = await result.current.mutate({ name: "Foo" }).then(
        (value) => ({ resolved: value }),
        (error) => ({ rejected: error }),
      );
    });

    expect(outcome).toEqual({ resolved: undefined });
    expect(result.current.error).toBeNull();
  });
});

/**
 * Like apiMock, but each request waits until the test answers it: `pending` collects one
 * { variables, answer(body) } per request, in the order they were sent.
 */
const deferredApiMock = (pending) => () => (next) => (action) => {
  const rsaa = action[RSAA];
  if (!rsaa) return next(action);
  const { variables } = JSON.parse(rsaa.body);
  const [req, resp] = rsaa.types;
  next({ type: req.type ?? req, meta: req.meta });
  return new Promise((resolve) => {
    pending.push({
      variables,
      answer: (body) => {
        const result = { type: resp.type ?? resp, payload: body, meta: resp.meta };
        next(result);
        resolve(result);
      },
    });
  });
};

const PICKER_QUERY = `
    query Picker($search: String) {
      paymentCycle(search: $search) { edges { node { code } } }
    }
  `;

const cycles = (...codes) => ({ data: { paymentCycle: { edges: codes.map((code) => ({ node: { code } })) } } });

describe("useGraphqlQuery", () => {
  // A picker queries once when it opens and again for what is typed. The server may answer
  // the opening query last: its page of options then replaced the searched ones, and the
  // option typed could not be picked.
  it("keeps the answer to the latest variables when an earlier request is answered last", async () => {
    const pending = [];
    const store = createStore(
      (state, action) => ({ core: reducer(state?.core, action) }),
      applyMiddleware(thunk, deferredApiMock(pending)),
    );
    const wrapper = ({ children }) => <Provider store={store}>{children}</Provider>;
    const { result, rerender } = renderHook(({ variables }) => useGraphqlQuery(PICKER_QUERY, variables, { skip: true }), {
      wrapper,
      initialProps: { variables: {} },
    });

    rerender({ variables: { search: null } });
    rerender({ variables: { search: "PCY2" } });
    expect(pending.map((p) => p.variables.search)).toEqual([null, "PCY2"]);

    await act(async () => pending[1].answer(cycles("PCY2")));
    await act(async () => pending[0].answer(cycles("PCY1")));

    expect(result.current.isLoading).toBe(false);
    expect(result.current.data).toEqual(cycles("PCY2").data);
  });

  describe("while the user of the page is no longer the one signed in", () => {
    const signIn = (user) => window.localStorage.setItem(SIGNED_IN_USER_KEY, JSON.stringify(user));

    /** A page that has read a cycle and polls it, either way a page polls. */
    const openPollingPage = async () => {
      let code = 0;
      const { store, queries, wrapper } = setup(() => cycles(`PCY${(code += 1)}`));
      store.dispatch({ type: "CORE_USERS_CURRENT_USER_RESP", payload: { id: "id-agent", username: "agent" } });
      setPageUser("id-agent");
      const { result, rerender } = renderHook(
        ({ search, refreshKey }) => useGraphqlQuery(PICKER_QUERY, { search }, { keepStale: true, refreshKey }),
        { wrapper, initialProps: { search: "PCY", refreshKey: 0 } },
      );
      await act(async () => {});
      let tick = 0;
      return {
        store,
        queries,
        result,
        polls: {
          refetch: () => act(async () => result.current.refetch()),
          refreshKey: () => act(async () => rerender({ search: "PCY", refreshKey: (tick += 1) })),
        },
        search: (search) => act(async () => rerender({ search, refreshKey: tick })),
      };
    };

    afterEach(() => {
      setPageUser(null);
      window.localStorage.clear();
    });

    it.each(["refetch", "refreshKey"])(
      "keeps what it shows and goes on when that user is back, polling by %s",
      async (way) => {
        const page = await openPollingPage();
        const poll = page.polls[way];

        signIn("id-admin");
        await poll();
        await poll();
        expect(page.queries).toHaveLength(1);
        expect(page.result.current).toMatchObject({ isLoading: false, error: null, data: cycles("PCY1").data });
        expect(page.store.getState().core.signedInUserChanged).toBe(false);

        signIn("id-agent");
        await poll();
        expect(page.queries).toHaveLength(2);
        expect(page.result.current).toMatchObject({ isLoading: false, error: null, data: cycles("PCY2").data });
      },
    );

    it("opens the reload prompt for another query", async () => {
      const page = await openPollingPage();

      signIn("id-admin");
      await page.search("other");

      expect(page.queries).toHaveLength(1);
      expect(page.store.getState().core.signedInUserChanged).toBe(true);
      expect(page.result.current.error).toBeTruthy();
    });

    it("opens the reload prompt for a query asked for the first time", async () => {
      const { store, queries, wrapper } = setup(() => cycles("PCY1"));
      store.dispatch({ type: "CORE_USERS_CURRENT_USER_RESP", payload: { id: "id-agent", username: "agent" } });
      setPageUser("id-agent");
      const { result } = renderHook(() => useGraphqlQuery(PICKER_QUERY, {}, { skip: true }), { wrapper });

      signIn("id-admin");
      await act(async () => result.current.refetch());

      expect(queries).toEqual([]);
      expect(store.getState().core.signedInUserChanged).toBe(true);
    });
  });
});
