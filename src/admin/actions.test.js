import { beforeEach, describe, expect, it, vi } from "vitest";

import { createUser, deleteUser, fetchUsersSummaries, updateUser } from "./actions";
import adminReducer from "./reducer";
import { journalize } from "../actions";
import { makeStore, mockModulesManager } from "../testing";

const graphqlAnswer = (body) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

const noUsers = {
  data: {
    users: {
      totalCount: 0,
      pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
      edges: [],
    },
  },
};

const sent = (fetchMock) => JSON.parse(fetchMock.mock.calls[0][1].body);

describe("fetchUsersSummaries", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(graphqlAnswer(noUsers));
    vi.stubGlobal("fetch", fetchMock);
  });

  // The Users searcher greys deleted users out from iUser.active (OP-3205).
  it("asks for the interactive user's deletion marker", async () => {
    await makeStore().dispatch(fetchUsersSummaries(mockModulesManager(), ["first: 10"]));

    expect(sent(fetchMock).query).toMatch(/iUser\{(?:[^{}]|\{[^{}]*\})*\bactive\b/);
  });
});

describe("a change of a user", () => {
  const user = { username: "jdoe", userTypes: ["INTERACTIVE"], roles: [], districts: [] };
  const saved = { ...user, id: "7" };
  const QUEUED = { status: 0, success: false, error: null };
  const REFUSED = { status: 1, success: false, error: '[{"message":"failed","detail":"This account is a superuser"}]' };
  const DONE = { status: 2, success: true, error: null };

  // Answers like the server: the fields the request asks for, and no other.
  const answering = (outcome) =>
    vi.fn(async (url, { body }) => {
      const { query, variables } = JSON.parse(body);
      const [, name, selection] = query.match(/(\w+User)\s*\([^)]*\)\s*\{([^}]*)\}/) ?? [];
      if (!name) return graphqlAnswer({ data: { mutationLogs: { edges: [] } } });
      const clientMutationId = variables?.input.clientMutationId ?? query.match(/clientMutationId: "([^"]+)"/)[1];
      const result = { clientMutationId, internalId: "42", ...outcome };
      return graphqlAnswer({
        data: { [name]: Object.fromEntries(selection.trim().split(/\s+/).map((field) => [field, result[field] ?? null])) },
      });
    });

  /** The journal entry once the form has journalled the mutation its reducer holds. */
  const journalEntry = async (action, outcome) => {
    vi.stubGlobal("fetch", answering(outcome));
    const store = makeStore({ reducers: { admin: adminReducer } });
    await store.dispatch(action);
    await vi.waitFor(() => expect(store.getState().admin.submittingMutation).toBe(false));
    store.dispatch(journalize(store.getState().admin.mutation));
    const { mutations } = store.getState().core;
    expect(mutations).toHaveLength(1);
    return mutations[0];
  };

  describe.each([
    ["createUser", () => createUser(mockModulesManager(), user, "Create user")],
    ["updateUser", () => updateUser(mockModulesManager(), saved, "Update user")],
    ["deleteUser", () => deleteUser(mockModulesManager(), saved, "Delete user")],
  ])("%s", (name, action) => {
    it("stays under way in the journal until the server has made it", async () => {
      expect((await journalEntry(action(), QUEUED)).status).toBe(0);
    });

    it("is a failure with its reason when the server refuses it", async () => {
      expect(await journalEntry(action(), REFUSED)).toMatchObject({ status: 1, error: REFUSED.error });
    });

    it("is done when the server has made it", async () => {
      expect((await journalEntry(action(), DONE)).status).toBe(2);
    });
  });
});
