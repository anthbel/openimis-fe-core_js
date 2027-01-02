import { RSAA } from "redux-api-middleware";
import uuid from "lodash-uuid";
import _ from "lodash";
import {
  clearExpiredSession,
  CSRF_TOKEN_MUTATION,
  formatQuery,
  formatPageQuery,
  formatPageQueryWithCount,
  formatGQLString,
  formatMutation,
  formatServerError,
  isCsrfRefusalBeforeExecution,
  isSessionError,
  isImpersonationError,
  decodeId,
} from "./helpers/api";
import * as Sentry from "@sentry/react";
import { getLocalStorage, setLocalStorage } from "./helpers/useLocalStorage";
import { scrubSecrets } from "./helpers/secrets";
import {
  beginSignIn,
  getSignedInUser,
  isAnotherUserSignedIn,
  isPageUserSignedIn,
  recordSignedInUser,
  setPageUser,
} from "./helpers/signedInUser";
import { MUTATION_ERROR, MUTATION_SUCCESS } from "./helpers/mutations";
import { isUnauthenticatedRoute, onLogout } from "./helpers/utils";
import { extractMutationResult, storeMutationResult } from "./helpers/mutationAlert";

const REQUESTED_WITH = "webapp";

const ROLE_FULL_PROJECTION = () => [
  "id",
  "uuid",
  "name",
  "altLanguage",
  "isSystem",
  "isBlocked",
  "validityFrom",
  "validityTo",
];

const ROLERIGHT_FULL_PROJECTION = () => ["rightId"];

const LANGUAGE_FULL_PROJECTION = () => ["name", "code"];

const MODULEPERMISSION_FULL_PROJECTION = () => ["modulePermsList{moduleName, permissions{permsName, permsValue}}"];

const CUSTOM_FILTER_FULL_PROJECTION = () => [
  "type",
  "code",
  "possibleFilters {field, filter, type, options {value, label}}",
];

export function fetchCustomFilter(params) {
  const payload = formatQuery("customFilters", params, CUSTOM_FILTER_FULL_PROJECTION());
  return graphql(payload, "FETCH_CUSTOM_FILTER");
}

function getApiUrl() {
  let _baseApiUrl = process.env.REACT_APP_API_URL ?? "/api";
  if (_baseApiUrl.indexOf("/") !== 0) {
    _baseApiUrl = `/${_baseApiUrl}`;
  }
  return _baseApiUrl;
}

export const baseApiUrl = getApiUrl();

function getCsrfToken() {
  const CSRF_TOKEN_NAME = "csrftoken";
  const CSRF_NOT_FOUND = null;

  if (typeof document === "undefined") {
    return CSRF_NOT_FOUND;
  }

  const prefix = `${CSRF_TOKEN_NAME}=`;
  const cookieArray = document.cookie.split("; ");

  const csrfCookie = cookieArray.find((cookie) => cookie.startsWith(prefix));
  return csrfCookie ? csrfCookie.slice(prefix.length) : CSRF_NOT_FOUND;
}

/**
 * The CSRF token a request is sent with. Storage holds only a token the server issued through getCsrfToken.
 * The csrftoken cookie, which another application on the same host may set (cookies ignore the port), is read
 * live on each request and only when nothing is stored.
 */
const csrfTokenToSend = () => getLocalStorage("csrfToken") ?? getCsrfToken();

const requestHeaders = (csrfToken, impersonatedUser) => ({
  "Content-Type": "application/json",
  "X-Requested-With": "XMLHttpRequest",
  "X-CSRFToken": csrfToken,
  ...(impersonatedUser && { "X-Impersonate-User": decodeId(impersonatedUser.id) }),
});

export function apiHeaders() {
  let headers = {
    "Content-Type": "application/json",
  };
  return headers;
}

export function cacheFilters(key, filters) {
  return (dispatch) => {
    dispatch({ type: "CORE_CACHE_FILTER", payload: { [key]: filters } });
  };
}

export function resetCacheFilters(key) {
  return (dispatch) => {
    dispatch({ type: "CORE_CACHE_FILTER_RESET", payload: key });
  };
}

// A mutation response is any response whose meta carries a clientMutationId:
// only `formatMutation` call sites put one there. Queries that *filter* by a
// client mutation id pass it inside the GraphQL filter string, not in params,
// so they cannot be mistaken for one.
//
// Secrets are masked before the entry is kept: `params` can hold the raw
// mutation input, which for the password mutations is the plaintext password.
export function autoJournalize(params, outcome) {
  return (dispatch) => {
    if (!params?.clientMutationId) return;
    const entry = scrubSecrets(params, params.secretFields ?? []);
    dispatch(journalize(outcome ? { ...entry, ...outcome } : entry));
  };
}

// A mutation that runs inline answers with its own outcome - `success`, plus
// `error` when it failed - instead of only a clientMutationId to be polled.
// That shape is what tells the two families apart from the client side.
/**
 * Outcome of a mutation the server refused outright - a GraphQL error, or a transport
 * failure - or `undefined` when the response was accepted.
 *
 * A refused mutation never reaches the queue, so it has no MutationLog to poll: without
 * this it would sit in the journal as "processing" for ever, re-polled every two seconds.
 */
export function mutationRejection(response) {
  const errors = response?.payload?.errors;
  if (errors?.length) {
    return { status: MUTATION_ERROR, error: mutationErrorText(errors) || JSON.stringify(errors) };
  }
  if (response?.error) {
    return { status: MUTATION_ERROR, error: formatServerError(response.payload) };
  }
  return undefined;
}

export function immediateMutationOutcome(response) {
  const data = response?.payload?.data;
  if (!data || typeof data !== "object") return undefined;
  for (const result of Object.values(data)) {
    if (result && typeof result.success === "boolean") {
      return {
        status: result.success ? MUTATION_SUCCESS : MUTATION_ERROR,
        // Through the same reader the journal uses for a MutationLog error, so
        // that an entry reads the same whether its outcome came from the
        // response or from a polled log.
        error: result.error ? mutationErrorText(result.error) : null,
      };
    }
  }
  return undefined;
}

export function journalize(mutation, meta) {
  // status first, so a caller that already knows the outcome keeps it: a
  // synchronous mutation is finished by the time it is journalled.
  return (dispatch) => {
    const toAdd = mutation ? { status: 0, ...mutation } : { status: 0 };
    dispatch({ type: "CORE_MUTATION_ADD", payload: toAdd, meta });
  };
}

/**
 * Keeps the mutation payload (status, message, metadata) around so the journal and the completion
 * snackbar can show the full picture on demand; the mutation log alone does not carry the metadata.
 */
function recordMutationResponse(dispatch, response) {
  const result = extractMutationResult(response?.payload?.data);
  if (result) {
    storeMutationResult(result);
    dispatch({ type: "CORE_MUTATION_RESULT", payload: result });
  }
}

export function fetchMaxLengthConstraints() {
  const payload = formatQuery("maxLengthConstraints", {}, ["constraints"]);
  return graphql(payload, "FETCH_MAX_LENGTH_CONSTRAINTS");
}

export function graphql(payload, type = "GRAPHQL_QUERY", params = {}) {
  let req = type + "_REQ";
  let resp = type + "_RESP";
  let err = type + "_ERR";
  if (Array.isArray(type)) {
    [req, resp, err] = type;
  }
  return async (dispatch) => {
    try {
      const response = await dispatch(
        fetch({
          endpoint: `${baseApiUrl}/graphql`,
          method: "POST",
          body: JSON.stringify({ query: payload }),
          types: [
            {
              type: req,
              meta: params,
            },
            {
              type: resp,
              meta: params,
            },
            {
              type: err,
              meta: params,
            },
          ],
        }),
      );
      if (response?.notSent) return response;
      if (response?.error) {
        dispatch(coreAlert(formatServerError(response.payload)));
      }

      // Journalled centrally: a module no longer has to remember to call
      // journalize() itself, and forgetting a reducer case can no longer cost
      // the journal entry. The add is idempotent per clientMutationId, so the
      // per-module calls still in place do not produce a duplicate.
      dispatch(autoJournalize(params));
      // Then keep the response metadata the completion alert renders. Order
      // matters: the alert only announces a mutation the journal first saw.
      recordMutationResponse(dispatch, response);

      // Impersonation and session errors are handled in fetch(); surface the response.
      return response;
    } catch (err) {
      console.error(err);
      return { error: true, payload: { message: err?.message || "Unknown error" } };
    }
  };
}

export function graphqlWithVariables(operation, variables, type = "GRAPHQL_QUERY", params = {}, customHeaders = {}, options = {}) {
  let req, resp, err;
  if (Array.isArray(type)) {
    [req, resp, err] = type;
  } else {
    req = type + "_REQ";
    resp = type + "_RESP";
    err = type + "_ERR";
  }
  return async (dispatch) => {
    const response = await dispatch(
      fetch({
        endpoint: `${baseApiUrl}/graphql`,
        method: "POST",
        body: JSON.stringify({ query: operation, variables }),
        silent: options.silent,
        renewsToken: options.renewsToken,
        headers: {
          ...customHeaders,
        },
        types: [
          {
            type: req,
            meta: params,
          },
          {
            type: resp,
            meta: params,
          },
          {
            type: err,
            meta: params,
          },
        ],
      }),
    );
    if (response?.notSent) return response;
    dispatch(autoJournalize(params));
    recordMutationResponse(dispatch, response);
    return response;
  };
}

export function prepareMutation(operation, input, params = {}) {
  if (!params.clientMutationId) {
    params.clientMutationId = uuid.uuid();
  }

  const variables = {
    input: {
      ...input,
      ...params,
    },
  };

  return { operation, variables, clientMutationId: params.clientMutationId };
}

/**
 * Readable text of a failed mutation's error as waitForMutation returns it: a service
 * error {message, detail}, a list of them, or plain text.
 */
export function mutationErrorText(error) {
  const describe = (e) => {
    if (!e || typeof e !== "object") return e ? String(e) : "";
    return [e.message, e.detail].filter(Boolean).join(": ");
  };
  return (Array.isArray(error) ? error.map(describe) : [describe(error)]).filter(Boolean).join("; ");
}

export function waitForMutation(clientMutationId) {
  return async (dispatch) => {
    let attempts = 0;
    let res;
    do {
      // Each poll after the first waits a little longer, whether or not the log exists yet.
      if (attempts > 0) {
        await new Promise((resolve) => setTimeout(resolve, 100 * attempts));
      }
      const response = await dispatch(
        graphqlWithVariables(
          `
        query ($clientMutationId: String) {
          mutationLogs (clientMutationId: $clientMutationId) {
            edges {
              node {
                status
                clientMutationId
                jsonContent
                error
              }
            }
          }
        }
      `,
          { clientMutationId },
        ),
      );
      // A failed or unanswered poll says nothing about the mutation: the outcome is unknown.
      if (response.error || response.payload?.errors || !response.payload?.data?.mutationLogs) {
        return null;
      }
      res = response.payload.data.mutationLogs.edges[0]?.node;
    } while ((!res || res.status === 0) && attempts++ < 10);
    if (res && res.status === 1 && res.error) {
      // Service errors are stored as JSON; an exception raised while running the
      // mutation is stored as plain text.
      try {
        return { ...res, error: JSON.parse(res.error) };
      } catch (e) {
        return res;
      }
    }
    return res;
  };
}

export function graphqlMutation(
  mutation,
  variables,
  type = "CORE_TRIGGER_MUTATION",
  params = {},
  wait = true,
  customHeaders = {},
) {
  let clientMutationId;
  if (variables?.input) {
    clientMutationId = uuid.uuid();
    variables.input.clientMutationId = clientMutationId;
  }
  // Modules name the entry in the input, useGraphqlMutation callers may name it in the
  // params instead. Resolved once: every journalling of this mutation must carry it, since
  // a later one merges over the entry and an undefined label would erase the first.
  const clientMutationLabel = variables?.input?.clientMutationLabel ?? params.clientMutationLabel;
  return async (dispatch) => {
    const notSent = dispatch(stopForChangedUser());
    if (notSent) return clientMutationId ? undefined : notSent;

    // The user asked for this, so it belongs in the journal whatever becomes of it -
    // including a rejection. Added before the request so the journal sees it processing:
    // an entry that only ever appears final raises no completion notice.
    if (clientMutationId) {
      dispatch(
        autoJournalize({
          ...params,
          clientMutationId,
          clientMutationLabel,
          requestDateTime: new Date().toISOString(),
        }),
      );
    }
    const response = await dispatch(graphqlWithVariables(mutation, variables, type, params, customHeaders));
    if (clientMutationId) {
      // Refused outright: no queue, no MutationLog, nothing to poll. Complete the entry
      // here or it stays "processing" for ever.
      const rejection = mutationRejection(response);
      if (rejection) {
        dispatch(journalize({ clientMutationId, ...rejection }));
        return response?.payload?.data;
      }
      // Whether a mutation ran inline or was queued is the backend's business,
      // not the user's: both get a journal entry. A synchronous one already
      // carries its result here, so it is journalled as final rather than added
      // as pending - it has no MutationLog to poll either, because that family
      // extends ClientIDMutation rather than OpenIMISMutation (OP-3178), and a
      // pending entry would be re-polled for ever.
      const outcome = immediateMutationOutcome(response);
      if (outcome) {
        dispatch(autoJournalize({ ...params, clientMutationId, clientMutationLabel }, outcome));
        return response?.payload?.data;
      }
      dispatch(fetchMutation(clientMutationId));
      if (wait) {
        return dispatch(waitForMutation(clientMutationId));
      } else {
        return response?.payload?.data;
      }
    }
    return response;
  };
}

function storeIssuedCsrfToken(response) {
  const csrfToken = response?.payload?.data?.getCsrfToken?.csrfToken ?? null;
  if (csrfToken) {
    setLocalStorage("csrfToken", csrfToken);
  }
  return csrfToken;
}

let csrfRenewal = null;

/**
 * Asks the server for a new CSRF token and stores it; resolves to null when it issues none.
 * Callers share the request in flight: a session holds one token, so a second request would void
 * the token the first one returned. The request is silent, which keeps it out of the renewal.
 */
function renewCsrfToken(dispatch, authorization) {
  csrfRenewal ??= dispatch(
    graphqlWithVariables(
      CSRF_TOKEN_MUTATION,
      {},
      ["CORE_AUTH_CSRTOKEN_REQ", "CORE_AUTH_CSRTOKEN_RESP", "CORE_AUTH_CSRTOKEN_ERR"],
      {},
      authorization ? { Authorization: authorization } : {},
      { silent: true },
    ),
  )
    .then(storeIssuedCsrfToken)
    .finally(() => {
      csrfRenewal = null;
    });
  return csrfRenewal;
}

async function isRefusedForCsrfToken(response, init) {
  const text = await response.clone().text();
  // Spares parsing every response twice.
  if (!/csrf/i.test(text)) return false;
  try {
    return isCsrfRefusalBeforeExecution(JSON.parse(init.body).query, JSON.parse(text));
  } catch {
    return false;
  }
}

// The REST API checks the token while it authenticates the request, before any handling, and answers this.
async function isRestRefusedForCsrfToken(response) {
  if (response.status !== 403) return false;
  try {
    return String((await response.clone().json()).detail).startsWith("CSRF Failed");
  } catch {
    return false;
  }
}

/**
 * Whether the credentials a request travels with still identify the user of the page: another user
 * may have signed in from another tab or outside the frontend. The page is stopped when the server
 * names another user. False too when the server does not answer or the page has no user.
 */
async function isSentByPageUser(getState, endpoint, init) {
  const username = getState().core?.user?.username;
  if (!username || !isPageUserSignedIn()) return false;
  try {
    const body = JSON.stringify({ query: "{ user { id username } }" });
    const response = await window.fetch(endpoint, { ...init, body });
    const user = (await response.json()).data?.user;
    if (user?.username === username) return true;
    // An impersonated user is not the one signed in.
    if (user && !init.headers["X-Impersonate-User"]) recordSignedInUser(decodeId(user.id));
    return false;
  } catch {
    return false;
  }
}

/**
 * Sends a request, and once more with a new CSRF token when `isRefused` tells that the server refused the one it
 * carried before doing anything. The answer to the second attempt is final. A refusal is returned as is when no
 * new token follows it or when another user is signed in, checked before a token is asked for or stored.
 * `graphqlRequest`, the endpoint and init of a GraphQL request with the same credentials, serves that check for a
 * request that is not a GraphQL one.
 */
const sendRenewingCsrfToken =
  (dispatch, getState, { isRefused = isRefusedForCsrfToken, graphqlRequest } = {}) =>
  async (endpoint, init) => {
    const response = await window.fetch(endpoint, init);
    if (!(await isRefused(response, init))) return response;
    if (!(await isSentByPageUser(getState, ...(graphqlRequest ?? [endpoint, init])))) return response;

    // Another request may have renewed the token since this one was sent.
    const stored = getLocalStorage("csrfToken");
    const csrfToken =
      stored && stored !== init.headers["X-CSRFToken"]
        ? stored
        : await renewCsrfToken(dispatch, init.headers.Authorization);
    if (!csrfToken || !isPageUserSignedIn()) return response;
    return window.fetch(endpoint, { ...init, headers: { ...init.headers, "X-CSRFToken": csrfToken } });
  };

/**
 * Opens the reload prompt when the user of the page is no longer the one signed in to the browser, closes it
 * otherwise, and returns whether it is open. Reads the local storage only; no request is sent.
 */
export function checkSignedInUser() {
  return (dispatch, getState) => {
    const core = getState().core;
    const changed = Boolean(core?.user) && !isPageUserSignedIn();
    if (changed !== Boolean(core?.signedInUserChanged)) {
      dispatch({ type: "CORE_SIGNED_IN_USER_CHANGED", payload: changed });
    }
    return changed;
  };
}

/** Closes the reload prompt. The page stays stopped: its next request opens the prompt again. */
export function dismissSignedInUserChange() {
  return { type: "CORE_SIGNED_IN_USER_CHANGED", payload: false };
}

/**
 * To call before a request. Returns null when the page may send it; otherwise opens the reload prompt and
 * returns the answer to hand back in place of the server's, an error marked `notSent`.
 */
export function stopForChangedUser() {
  return (dispatch) =>
    dispatch(checkSignedInUser())
      ? { error: true, notSent: true, payload: { message: "Not sent: the signed-in user has changed" } }
      : null;
}

const isOwnApi = (url) => {
  const { origin, pathname } = new URL(url, window.location.href);
  return origin === window.location.origin && pathname.startsWith(`${baseApiUrl}/`);
};

/**
 * `window.fetch(url, init)` for a REST request to this site's API that changes something, such as a file upload:
 * it carries the CSRF token, and is sent once more with a new one when the server refused that one. To dispatch.
 * `init.headers` is a plain object. Resolves to the Response, or to null when the signed-in user has changed: the
 * server has then done nothing with the request, and the reload prompt is open. Rejects as `window.fetch` does,
 * and with a TypeError, nothing sent, for an address outside the API.
 */
export function fetchWithCsrfToken(url, init = {}) {
  return async (dispatch, getState) => {
    if (!isOwnApi(url)) throw new TypeError("Not an address of this site's API");
    if (dispatch(stopForChangedUser())) return null;

    const csrfToken = csrfTokenToSend();
    const send = sendRenewingCsrfToken(dispatch, getState, {
      isRefused: isRestRefusedForCsrfToken,
      graphqlRequest: [
        `${baseApiUrl}/graphql`,
        { method: "POST", headers: requestHeaders(csrfToken, getState().core?.impersonatedUser) },
      ],
    });
    const response = await send(url, {
      ...init,
      // A redirect to another site would take the token with it.
      mode: "same-origin",
      headers: { ...init.headers, ...(csrfToken && { "X-CSRFToken": csrfToken }) },
    });
    // The check before a second attempt may have found another user signed in.
    if ((await isRestRefusedForCsrfToken(response)) && dispatch(checkSignedInUser())) return null;
    return response;
  };
}

export function fetch(config) {
  // `silent` requests own their 401 handling: no dialog and no cleanup here, so
  // the caller (boot probe) can still refresh. Must not reach the RSAA action.
  const { silent, renewsToken = !silent, ...rsaaConfig } = config;
  const renewsCsrfToken = renewsToken && config.endpoint === `${baseApiUrl}/graphql`;

  const csrfToken = csrfTokenToSend();

  return async (dispatch, getState) => {
    if (!silent) {
      const notSent = dispatch(stopForChangedUser());
      if (notSent) return notSent;
    }

    const state = getState();
    const impersonatedUser = state.core?.impersonatedUser;
    let action;

    try {
      action = await dispatch({
        [RSAA]: {
          ...(renewsCsrfToken && { fetch: sendRenewingCsrfToken(dispatch, getState) }),
          ...rsaaConfig,
          headers: { ...requestHeaders(csrfToken, impersonatedUser), ...rsaaConfig.headers },
        },
      });

      // Session error detection uses a minimal extraction; full error reporting is consolidated below.
      // On a failed request redux-api-middleware puts the HTTP status on the
      // ApiError itself (payload.status); payload.response is the parsed body.
      const payload = action?.payload || {};
      const response = payload?.response;
      const status = payload?.status ?? response?.status;
      const gqlErrors = payload?.errors || response?.errors || [];

      if (isImpersonationError(gqlErrors)) {
        dispatch({ type: "CORE_STOP_IMPERSONATION" });
        dispatch(coreAlert("Impersonation ended", "Invalid impersonation target. Impersonation has been stopped."));
        dispatch(loadUser());
        return action;
      }

      if (isSessionError(status, gqlErrors)) {
        dispatch({ type: "CORE_STOP_IMPERSONATION" });
        // Silent requests (boot probe/refresh) surface the error so the caller
        // can decide — it may still refresh — instead of clearing cookies now.
        // When another tab signed out or signed another user in, the reload prompt opens instead of this dialog.
        if (!silent && !dispatch(checkSignedInUser())) {
          if (isUnauthenticatedRoute()) {
            await clearExpiredSession();
            dispatch({ type: "CORE_AUTH_LOGOUT" });
          } else {
            dispatch(
              coreConfirm("Session Expired", "Your session has expired, You will be redirected to the login page.", {
                onConfirm: () => onLogout(dispatch),
              }),
            );
          }
        }
        return action;
      }
    } catch (err) {
      // Synthesize an error action so the single post-try/catch reporting + return path handles it uniformly.
      action = {
        error: true,
        payload: {
          originalError: err,
          message: err?.message || "Network or request failure",
        },
      };
    }

    // Consolidated single location for all Sentry error reporting (action?.error and standalone GQL errors).
    // This runs for normal error responses and for exceptions synthesized in catch.
    const endpoint = config.endpoint;
    const response = action?.payload?.response;
    const status = response?.status;
    const statusText = response?.statusText;
    const gqlErrors = action?.payload?.errors || response?.errors || [];
    const message =
      action?.payload?.message ||
      action?.payload?.originalError?.message ||
      (typeof action?.error === "object" ? action.error.message : undefined);

    if (action?.error) {
      let errorMessage = "";
      if (!response && !message) {
        errorMessage = "Server not responding";
      } else if (status) {
        errorMessage = `HTTP ${status}: ${statusText || "Unknown status"}`;
      } else if (gqlErrors?.length > 0) {
        errorMessage = `GraphQL Error: ${gqlErrors.map((e) => e.message).join("; ")}`;
      } else if (message) {
        errorMessage = `Network or API Error: ${message}`;
      } else {
        errorMessage = "Unknown error during API call";
      }
      console.error(errorMessage, { originalError: action?.payload?.originalError, payload: action?.payload });
      Sentry.captureException(new Error(errorMessage), {
        level: "error",
        tags: {
          endpoint,
          status: status || "no-status",
          type: config.method || "unknown-method",
        },
        extra: {
          endpoint,
          status,
          statusText,
          body: config.body,
          response: action.payload,
        },
      });
    }

    if (!action?.error && gqlErrors?.length > 0) {
      Sentry.captureException(new Error(`GraphQL Error: ${gqlErrors.map((e) => e.message).join("; ")}`), {
        level: "error",
        tags: {
          endpoint,
          type: config.method || "unknown-method",
        },
        extra: {
          endpoint,
          errors: gqlErrors,
          query: config.body,
        },
      });
    }

    return action || { error: true, payload: null };
  };
}

export function loadUser(options = {}) {
  return fetch({
    endpoint: `${baseApiUrl}/core/users/current_user/`,
    method: "GET",
    silent: options.silent,
    types: ["CORE_USERS_CURRENT_USER_REQ", "CORE_USERS_CURRENT_USER_RESP", "CORE_USERS_CURRENT_USER_ERR"],
  });
}

export function saveCurrentUserDefaultRowsPerPage(defaultRowsPerPage, clientMutationLabel = null) {
  return async (dispatch) => {
    try {
      const mutationResult = await dispatch(
        graphqlMutation(
          `
            mutation ($input: ChangeUserDefaultRowsPerPageMutationInput!) {
              changeUserDefaultRowsPerPage(input: $input) {
                internalId
                clientMutationId
              }
            }
          `,
          { input: { defaultRowsPerPage, clientMutationLabel } },
          "PROFILE_DEFAULT_ROWS_PER_PAGE_MUTATION",
          {},
        ),
      );
      if (!mutationResult || mutationResult?.error) return mutationResult;
      return dispatch(loadUser());
    } catch (e) {
      return { 
        error: true, 
        message: e?.message || 'An unexpected error occurred'
      };
    }
  };
}

export function login(credentials) {
  return async (dispatch) => {
    if (credentials) {
      const mutation = `mutation authenticate($username: String!, $password: String!) {
            tokenAuth(username: $username, password: $password) {
              refreshExpiresIn
            }
          }`;

      const restoreSignedInUser = beginSignIn();
      try {
        const response = await dispatch(
          graphqlMutation(
            mutation,
            credentials,
            ["CORE_AUTH_LOGIN_REQ", "CORE_AUTH_LOGIN_RESP", "CORE_AUTH_ERR"],
            {},
            false,
            {},
          ),
        );
        if (!response.payload?.data?.tokenAuth) restoreSignedInUser();
        if (response.payload?.errors?.length > 0) {
          const errorMessage = response.payload.errors[0].message;
          dispatch(authError({ message: errorMessage }));
          return { loginStatus: "CORE_AUTH_ERR", message: errorMessage };
        }

        const jwtToken = response.payload.data.tokenAuth.token;
        storeIssuedCsrfToken(await dispatch(fetchCsrfToken(jwtToken)));

        const action = await dispatch(loadUser());
        if (!action?.error) setPageUser(action?.payload?.id);
        return { loginStatus: action.type, message: action?.payload?.response?.detail ?? "" };
      } catch (error) {
        dispatch(authError({ message: error.message }));
        return { loginStatus: "CORE_AUTH_ERR", message: error.message };
      }
    }
  };
}

/**
 * Asks the server for the CSRF token bound to the session. `failureType` is the action a
 * non-2xx answer dispatches; the default, CORE_AUTH_ERR, signs the user out.
 */
export function fetchCsrfToken(jwtToken, failureType = "CORE_AUTH_ERR") {
  return async (dispatch) => {
    return dispatch(
      graphqlMutation(
        CSRF_TOKEN_MUTATION,
        {},
        ["CORE_AUTH_CSRTOKEN_REQ", "CORE_AUTH_CSRTOKEN_RESP", failureType],
        {},
        false,
        // Without a JWT the session cookie authenticates the request.
        jwtToken ? { "Authorization": `JWT ${jwtToken}` } : {},
      ),
    );
  };
}

export function refreshAuthToken(options = {}) {
  return (dispatch) => {
    const mutation = `
    mutation refreshAuthToken {
      refreshToken {
        refreshExpiresIn
      }
    }
  `;
    return dispatch(graphqlWithVariables(mutation, {}, "CORE_AUTH_REFRESH_TOKEN", {}, {}, options));
  };
}

export function initialize() {
  return async (dispatch) => {
    if (isUnauthenticatedRoute()) {
      dispatch({ type: "CORE_AUTH_LOGOUT" });
      return dispatch({ type: "CORE_INITIALIZED" });
    }

    const authFailed = (a) =>
      isSessionError(
        a?.payload?.status ?? a?.payload?.response?.status,
        a?.payload?.errors || a?.payload?.response?.errors || [],
      );

    const signedInUser = getSignedInUser();
    // Silent probe: a valid auth cookie (/front JWT or Django session) loads the user.
    let session = await dispatch(loadUser({ silent: true }));

    // If it failed, the access token (1d) may have expired while the refresh
    // token (30d) is still valid; try one silent refresh and re-probe. A cookie
    // session without a refresh token (e.g. Django) just fails the refresh.
    if (authFailed(session)) {
      const refresh = await dispatch(refreshAuthToken({ silent: true }));
      if (!refresh?.error && !authFailed(refresh)) {
        session = await dispatch(loadUser({ silent: true }));
      }
    }

    if (!session?.error) setPageUser(session?.payload?.id, signedInUser);

    // Act on the resolved session.
    if (authFailed(session)) {
      // Still unauthenticated: clear any stale session and show login. A record changed since the probe names a
      // user another tab signed in meanwhile, whose session and storage stay.
      if (getSignedInUser() === signedInUser) await clearExpiredSession();
      dispatch({ type: "CORE_AUTH_LOGOUT" });
    } else if (!session?.error && !getLocalStorage("csrfToken")) {
      // A session opened outside the login form, e.g. by a Django admin login, has no
      // stored token: ask the server for the one bound to the session. A failed request
      // leaves the user signed in and stores nothing, so fetch() keeps reading the cookie.
      storeIssuedCsrfToken(await dispatch(fetchCsrfToken(undefined, "CORE_AUTH_CSRTOKEN_ERR")));
    }

    return dispatch({ type: "CORE_INITIALIZED" });
  };
}

export function authError(error) {
  return {
    type: "CORE_AUTH_ERR",
    payload: error,
  };
}

/**
 * Ends the session on the server and in the browser.
 *
 * `logout` replaces the former deleteTokenCookie/deleteRefreshTokenCookie pair:
 * those only asked the browser to drop the cookies, leaving the Django session
 * that a staff login creates alive and still able to authenticate the REST API.
 * Requires a backend exposing the `logout` mutation.
 *
 * Resolves to true when the server confirmed the logout, false otherwise.
 */
export function logout() {
  return async (dispatch) => {
    const mutation = `
      mutation logout {
        logout {
          success
        }
      }
    `;
    // The session belongs to the user another tab signed in: only this page is signed out.
    if (isAnotherUserSignedIn()) {
      dispatch({ type: "CORE_AUTH_LOGOUT" });
      return true;
    }
    // Silent: a 401 or CSRF failure here must not raise the session-expired
    // dialog, whose confirmation calls straight back into logout. A request refused
    // for its CSRF token is still sent once more with a new one.
    const response = await dispatch(
      graphqlWithVariables(mutation, {}, "CORE_AUTH_LOGOUT_MUTATION", {}, {}, { silent: true, renewsToken: true }),
    );
    // A user who signed in meanwhile keeps their session: there is nothing to warn about.
    const succeeded =
      isAnotherUserSignedIn() ||
      Boolean(!response?.error && !response?.payload?.errors?.length && response?.payload?.data?.logout?.success);

    // The local state is cleared either way: leaving the app looking signed in
    // after a failed logout is worse than clearing it. Callers get the flag so
    // they can warn that the session may still be open on the server.
    dispatch({ type: "CORE_AUTH_LOGOUT" });
    return succeeded;
  };
}

export function fetchPasswordPolicy() {
  const payload = `query {
    passwordPolicy
  }`;
  return graphql(payload, "PASSWORD_POLICY_FIELDS");
}

export function fetchMutation(clientMutationId) {
  const payload = formatPageQuery(
    "mutationLogs",
    [`clientMutationId: "${clientMutationId}"`],
    [
      "id",
      "status",
      "success",
      "error",
      "clientMutationId",
      "clientMutationLabel",
      "clientMutationDetails",
      "requestDateTime",
      "jsonExt",
      "autogeneratedCode",
    ],
  );
  return graphql(payload, "CORE_MUTATION");
}

export function fetchHistoricalMutations(pageSize, afterCursor) {
  let filters = [`first: ${pageSize}`];
  if (!!afterCursor) {
    filters.push(`after: "${afterCursor}"`);
  }
  filters.push(`orderBy: "-request_date_time"`);
  const payload = formatPageQuery("mutationLogs", filters, [
    "id",
    "status",
    "error",
    "clientMutationId",
    "clientMutationLabel",
    "clientMutationDetails",
    "requestDateTime",
    "jsonExt",
  ]);
  return graphql(payload, "CORE_HISTORICAL_MUTATIONS");
}

export function coreAlert(titleOrObject, message, detail, type = "error") {
  let payload;

  if (_.isObject(titleOrObject)) {
    payload = {
      type: titleOrObject.type || "error",
      ...titleOrObject,
    };
  } else {
    payload = {
      title: titleOrObject,
      message,
      detail,
      type: type || "error",
    };
  }

  return (dispatch) => {
    dispatch({ type: "CORE_ALERT", payload });
  };
}

export function clearAlert() {
  return (dispatch) => {
    dispatch({ type: "CORE_ALERT_CLEAR" });
  };
}

// The answer to a confirmation belongs to whoever asked it, and to nobody else.
// The former `core.confirmed` flag had no record of who that was, so every mounted
// component watching it read an OK as the answer to its own question - and ran
// whatever action it had stored, including one the user had already cancelled
// (OP-3190); it is gone (OP-3229). The handlers are held here instead, so
// clearConfirm can call exactly the one that asked. They are deliberately not in the store: a function is not
// serialisable state, and nothing else has any business reading them.
let pendingConfirmHandlers = null;

/**
 * Ask the user to confirm something.
 *
 * @param {string} title
 * @param {string} message
 * @param {object|function|string|null} options `{ intent, onConfirm, onCancel }`. A bare
 *   function is taken as `onConfirm`; a bare string is the legacy `intent` argument.
 */
export function coreConfirm(title, message, options = null) {
  // A bare callback used to be stored as the intent and never called (OP-3229).
  const normalized =
    typeof options === "function"
      ? { onConfirm: options }
      : options && typeof options === "object"
        ? options
        : { intent: options };
  const { intent = null, onConfirm = null, onCancel = null } = normalized;
  // Only one dialog can be open, so a second ask replaces the first.
  pendingConfirmHandlers = onConfirm || onCancel ? { onConfirm, onCancel } : null;
  return (dispatch) => {
    dispatch({ type: "CORE_CONFIRM", payload: { title, message, intent } });
  };
}

export function clearConfirm(confirmed) {
  return (dispatch) => {
    const handlers = pendingConfirmHandlers;
    pendingConfirmHandlers = null;
    dispatch({ type: "CORE_CONFIRM_CLEAR" });
    // After the dispatch, so the dialog is closed before the action runs.
    if (confirmed) {
      handlers?.onConfirm?.();
    } else {
      handlers?.onCancel?.();
    }
  };
}

export function openExportConfigDialog() {
  return (dispatch) => {
    dispatch({ type: "CORE_OPEN_EXPORT_CONFIG_DIALOG" });
  };
}

export function closeExportConfigDialog() {
  return (dispatch) => {
    dispatch({ type: "CORE_CLOSE_EXPORT_CONFIG_DIALOG" });
  };
}

export function fetchRoles(params) {
  const payload = formatPageQueryWithCount("role", params, ROLE_FULL_PROJECTION());
  return graphql(payload, "CORE_ROLES");
}

export function fetchRole(params) {
  const payload = formatPageQuery("role", params, ROLE_FULL_PROJECTION());
  return graphql(payload, "CORE_ROLE");
}

export function fetchRoleRights(params) {
  const payload = formatPageQuery("roleRight", params, ROLERIGHT_FULL_PROJECTION());
  return graphql(payload, "CORE_ROLERIGHTS");
}

export function fetchModulesPermissions() {
  const payload = formatQuery("modulesPermissions", null, MODULEPERMISSION_FULL_PROJECTION());
  return graphql(payload, "CORE_MODULEPERMISSIONS");
}

export function fetchLanguages() {
  let payload = formatQuery("languages", null, LANGUAGE_FULL_PROJECTION());
  return graphql(payload, "CORE_LANGUAGES");
}

function formatRoleGQL(role) {
  return `
        ${!!role.uuid ? `uuid: "${role.uuid}"` : ""}
        ${!!role.name ? `name: "${formatGQLString(role.name)}"` : ""}
        ${!!role.altLanguage ? `altLanguage: "${formatGQLString(role.altLanguage)}"` : ""}
        ${role.isSystem !== null ? `isSystem: ${role.isSystem}` : ""}
        ${role.isBlocked !== null ? `isBlocked: ${role.isBlocked}` : ""}
        ${!!role.roleRights ? `rightsId: [${role.roleRights.join(",")}]` : ""}
    `;
}

export function createRole(role, clientMutationLabel) {
  let mutation = formatMutation("createRole", formatRoleGQL(role), clientMutationLabel);
  var requestedDateTime = new Date().toISOString();
  return graphql(mutation.payload, ["CORE_ROLE_MUTATION_REQ", "CORE_CREATE_ROLE_RESP", "CORE_ROLE_MUTATION_ERR"], {
    clientMutationId: mutation.clientMutationId,
    clientMutationLabel,
    requestedDateTime,
  });
}

export function updateRole(role, clientMutationLabel) {
  let mutation = formatMutation("updateRole", formatRoleGQL(role), clientMutationLabel);
  var requestedDateTime = new Date().toISOString();
  return graphql(mutation.payload, ["CORE_ROLE_MUTATION_REQ", "CORE_UPDATE_ROLE_RESP", "CORE_ROLE_MUTATION_ERR"], {
    clientMutationId: mutation.clientMutationId,
    clientMutationLabel,
    requestedDateTime,
  });
}

export function deleteRole(role, clientMutationLabel, clientMutationDetails = null) {
  let roleUuids = `uuids: ["${role.uuid}"]`;
  let mutation = formatMutation("deleteRole", roleUuids, clientMutationLabel, clientMutationDetails);
  var requestedDateTime = new Date().toISOString();
  return graphql(mutation.payload, ["CORE_ROLE_MUTATION_REQ", "CORE_DELETE_ROLE_RESP", "CORE_ROLE_MUTATION_ERR"], {
    clientMutationId: mutation.clientMutationId,
    clientMutationLabel,
    requestedDateTime,
  });
}

export function roleNameValidationCheck(mm, variables) {
  return graphqlWithVariables(
    `
      query ($roleName: String!) {
        isValid: validateRoleName(roleName: $roleName)
      }
    `,
    variables,
    `CORE_ROLE_NAME_VALIDATION_FIELDS`,
  );
}

export function roleNameValidationClear() {
  return (dispatch) => {
    dispatch({ type: `CORE_ROLE_NAME_VALIDATION_FIELDS_CLEAR` });
  };
}

export function roleNameSetValid() {
  return (dispatch) => {
    dispatch({ type: `CORE_ROLE_NAME_VALIDATION_FIELDS_SET_VALID` });
  };
}

export function saveCurrentPaginationPage(page, afterCursor, beforeCursor, module) {
  return (dispatch) => {
    dispatch({ type: "CORE_PAGINATION_PAGE", payload: { page, afterCursor, beforeCursor, module } });
  };
}

export function clearCurrentPaginationPage() {
  return (dispatch) => {
    dispatch({ type: "CORE_PAGINATION_PAGE_CLEAR" });
  };
}

export function toggleCurrentCalendarType(isSecondaryCalendarEnabled) {
  return (dispatch) => {
    dispatch({ type: "CORE_CALENDAR_TYPE_TOGGLE", payload: { isSecondaryCalendarEnabled } });
  };
}

export function changeUserLanguage(language, clientMutationLabel) {
  const mutation = formatMutation("changeUserLanguage", `languageId: "${language}"`, clientMutationLabel);
  const requestedDateTime = new Date().toISOString();

  // Its own types: CORE_MUTATION_* belongs to the mutation-log *fetch*, and
  // borrowing them left `fetchingMutations` stuck at true - the journal drawer
  // reads that flag - because CHANGE_USER_LANGUAGE_RESP matched no case.
  return graphql(mutation.payload, ["CHANGE_USER_LANGUAGE_REQ", "CHANGE_USER_LANGUAGE_RESP", "CHANGE_USER_LANGUAGE_ERR"], {
    actionType: "CHANGE_USER_LANGUAGE_RESP",
    clientMutationId: mutation.clientMutationId,
    clientMutationLabel,
    requestedDateTime,
  });
}

export function impersonateUser(user) {
  return async (dispatch) => {
    dispatch({ type: "CORE_IMPERSONATE_USER", payload: user });
    await dispatch(loadUser());
  };
}

export function setImpersonationDialogOpen(open) {
  return (dispatch) => dispatch({ type: "CORE_SET_IMPERSONATION_DIALOG", payload: open });
}

export function stopImpersonation() {
  return async (dispatch) => {
    dispatch({ type: "CORE_STOP_IMPERSONATION" });
    await dispatch(loadUser());
  };
}

// Re-export API helpers
export { formatPageQuery, formatPageQueryWithCount, formatMutation, decodeId };
