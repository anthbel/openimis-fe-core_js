import React from "react";
import _ from "lodash-uuid";
import { IconButton } from "@mui/material";
import GetIconComponent from "./icons";
import { getSignedInUser } from "./signedInUser";
import { clearLocalStorage, getLocalStorage } from "./useLocalStorage";

const SortIcon = GetIconComponent("UnfoldMore");
const SortAscIcon = GetIconComponent("ExpandLess");
const SortDescIcon = GetIconComponent("ExpandMore");

function _entityAndFilters(entity, filters) {
  return `${entity}${!!filters && filters.length ? `(${filters.join(",")})` : ""}`;
}

function capitalize(str) {
  return str.charAt(0).toUpperCase() + str.slice(1);
}

export function getOperationName(operation, entity) {
  return `${operation}${capitalize(entity)}`;
}

function _pageAndEdges(projections) {
  return `
    pageInfo { hasNextPage, hasPreviousPage, startCursor, endCursor}
    edges
    {
      node
      {
        ${projections.join(",")}
      }
    }`;
}

export function formatQuery(entity, filters, projections) {
  return `
query ${getOperationName("Get", entity)} {
  ${_entityAndFilters(entity, filters)}
  ${
    !!projections
      ? `{
    ${projections.join(",")}
  }`
      : ""
  }
}`;
}

export function formatNodeQuery(entityGQLType, nodeId, projections = ["id"]) {
  return `
query ${getOperationName("Get", "node")} {
  node (id: "${nodeId}") {
    ...on ${entityGQLType} {
      ${projections.join(",")}
    }
  }
}
`;
}

export function formatPageQuery(entity, filters, projections) {
  return `
query ${getOperationName("Get", entity)} {
  ${_entityAndFilters(entity, filters)}
  {
    ${_pageAndEdges(projections)}
  }
}`;
}

export function formatPageQueryWithCount(entity, filters, projections) {
  return `
query ${getOperationName("Get", entity)} {
  ${_entityAndFilters(entity, filters)}
  {
    totalCount
    ${_pageAndEdges(projections)}
  }
}`;
}

export function formatGQLString(str) {
  if (!str) return str;
  return str
    .replace(/[\"]/g, '\\"')
    .replace(/[\\]/g, "\\\\")
    .replace(/[\/]/g, "\\/")
    .replace(/[\b]/g, "\\b")
    .replace(/[\f]/g, "\\f")
    .replace(/[\n]/g, "\\n")
    .replace(/[\r]/g, "\\r")
    .replace(/[\t]/g, "\\t");
}

export function formatMutation(operationName, input, clientMutationLabel, clientMutationDetails) {
  const clientMutationId = _.uuid();
  const payload = `
    mutation ${operationName} {
      ${operationName}(
        input: {
          clientMutationId: "${clientMutationId}"
          clientMutationLabel: "${clientMutationLabel}"
          ${!!clientMutationDetails ? `clientMutationDetails: ${JSON.stringify(clientMutationDetails)}` : ""}
          ${input.trim()}
        }
      ) {
        clientMutationId
        internalId
        status
        success
        error
        message
        metadata
      }
    }`;
  return { clientMutationId, payload };
}

export function decodeId(id) {
  if (/^\d+$/.test(id)) return id;
  else return atob(id).split(":")[1];
}

export function encodeId(modulesManager, type, id) {
  return btoa(`${modulesManager.getRef(type)}:${id}`);
}

export function parseData(data) {
  if (!data) return [];
  return data["edges"].map((e) => e["node"]);
}

export function dispatchMutationReq(state, action) {
  const meta = action.meta || {};
  // Sanitize common non-serializable values (e.g. Date objects from older call sites)
  const requestedDateTime =
    meta.requestedDateTime instanceof Date ? meta.requestedDateTime.toISOString() : meta.requestedDateTime;
  const cleanMeta = {
    ...meta,
    requestedDateTime,
    id: meta.id || meta.clientMutationId || null,
  };
  return {
    ...state,
    submittingMutation: true,
    mutation: cleanMeta,
  };
}

export function dispatchMutationResp(state, service, action) {
  const prevMutation = state.mutation || {};
  const resData = action.payload?.data?.[service];
  const mutation = {
    ...prevMutation,
    id: resData?.internalId ?? prevMutation.id ?? null,
    status: resData?.status ?? prevMutation.status ?? (resData?.internalId ? 2 : 0),
    success: resData?.success ?? (resData?.status === 2),
    error: resData?.error ?? prevMutation.error ?? null,
    message: resData?.message ?? prevMutation.message ?? null,
    metadata: resData?.metadata ?? prevMutation.metadata ?? null,
  };
  return {
    ...state,
    submittingMutation: false,
    mutation,
  };
}

/**
 * Fallback for a module reducer's `default:` branch.
 *
 * A mutation response with no `case` of its own used to leave
 * `submittingMutation` stuck at `true` for the rest of the session, which
 * silently stopped that module journalling anything further. A forgotten case
 * should cost the page-specific side effect, never the module's mutation state.
 */
export function dispatchMutationDefault(state, action) {
  if (!state?.submittingMutation) return state;
  if (!action?.meta?.clientMutationId) return state;
  if (!/_(RESP|ERR)$/.test(action.type ?? "")) return state;
  return {
    ...state,
    submittingMutation: false,
  };
}

export function dispatchMutationErr(state, action) {
  return {
    ...state,
    alert: JSON.stringify(action.payload),
  };
}

export function pageInfo(data) {
  if (!data) return {};
  return { totalCount: data["totalCount"], ...data["pageInfo"] };
}

export function formatServerError(payload) {
  return {
    code: payload.status,
    message: payload.statusText,
    detail:
      !!payload.response && payload.response.errors ? payload.response.errors.map((e) => e.message).join("; ") : null,
  };
}

export function formatGraphQLError(payload) {
  if (!payload.errors) return null;
  // One denied field repeated over every row of a page yields the same message many
  // times over, which says nothing more than one copy of it does.
  const messages = [...new Set(payload.errors.map((e) => e.message))];
  return {
    code: "Data error",
    message: "Server returned data error status",
    detail: messages.join("; "),
  };
}

export const normalizeGraphqlErrorMessage = (message) =>
  String(message || "")
    .toLowerCase()
    .replace(/['"]/g, "")
    .trim();

// CSRF failures come back as HTTP 200 with the error in the body, so match by message.
export const isCsrfError = (error) =>
  normalizeGraphqlErrorMessage(error?.message).includes("csrf token missing or incorrect");

/**
 * True when the server refused a GraphQL request for its CSRF token and ran none of it, so that the
 * request can be sent again. A query only reads. A mutation request ran nothing when each of its
 * root fields is null with the refusal on the field itself: an error deeper in the result, or a
 * field without one, means a mutation ran.
 */
export const isCsrfRefusalBeforeExecution = (query, response) => {
  const refusals = (response?.errors ?? []).filter(isCsrfError);
  if (!refusals.length) return false;
  if (typeof query === "string" && !/\bmutation\b/.test(query)) return true;
  const fields = Object.entries(response.data ?? {});
  return (
    fields.length > 0 &&
    fields.every(
      ([field, value]) => value === null && refusals.some(({ path }) => path?.length === 1 && path[0] === field),
    )
  );
};

// True when the session needs re-authentication: HTTP 401 or a CSRF failure.
// Name is a misnomer (not a generic session error); kept to avoid a coordinated
// export rename in openimis-fe_js — isReauthRequired would fit better.
export const isSessionError = (status, gqlErrors = []) =>
  status === 401 || gqlErrors.some(isCsrfError);

export const isImpersonationError = (gqlErrors = []) => {
  return gqlErrors.some((error) => {
    const message = normalizeGraphqlErrorMessage(error?.message);
    return message.includes("invalid impersonation target");
  });
};

// Ends the session server side (Django session + refresh token) as well as
// deleting the cookies; the deleteTokenCookie/deleteRefreshTokenCookie pair this
// replaces only did the latter. Requires a backend exposing `logout`.
const LOGOUT_MUTATION = `
  mutation {
    logout {
      success
    }
  }
`;

export const CSRF_TOKEN_MUTATION = `mutation {
  getCsrfToken {
    csrfToken
  }
}`;

function getApiUrl() {
  let baseApiUrl = process.env.REACT_APP_API_URL ?? "/api";
  if (baseApiUrl.indexOf("/") !== 0) {
    baseApiUrl = `/${baseApiUrl}`;
  }
  return baseApiUrl;
}

const postWithCookies = (query, csrfToken) =>
  fetch(`${getApiUrl()}/graphql`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(csrfToken && { "X-CSRFToken": csrfToken }) },
    credentials: "include",
    body: JSON.stringify({ query }),
  });

// At some addresses the server asks a sign-out for the CSRF token of its session, and an ended session holds
// none: a refused sign-out is sent once more with a new one.
async function signOutAgain(refusal) {
  // The storage has been wiped: a signed-in user recorded now signed in meanwhile, and keeps their session.
  if (!(await refusal.json()).errors?.some(isCsrfError) || getSignedInUser()) return;
  const issued = await (await postWithCookies(CSRF_TOKEN_MUTATION)).json();
  const csrfToken = issued.data?.getCsrfToken?.csrfToken;
  if (csrfToken && !getSignedInUser()) await postWithCookies(LOGOUT_MUTATION, csrfToken);
}

/**
 * Wipes the local storage and asks the server to end the session of the browser's cookies. `signOut` marks a
 * sign-out the user asked for: it carries the stored token and is sent again when refused for it. Without it the
 * session has already failed and one request is sent.
 */
export const clearExpiredSession = async ({ signOut = false } = {}) => {
  if (typeof window === "undefined") {
    return;
  }

  // Read before the wipe: no new token is issued once the access token has expired.
  const csrfToken = signOut ? getLocalStorage("csrfToken") : null;
  clearLocalStorage();

  try {
    const response = await postWithCookies(LOGOUT_MUTATION, csrfToken);
    if (signOut) await signOutAgain(response);
  } catch (error) {
    console.warn("Failed to clear auth cookies", error);
  }
};

export function openBlob(data, filename, mime) {
  var a = document.createElement("a");
  a.style = "display: none";
  var blob = new Blob([data], { type: `application/${mime}` });
  var url = window.URL.createObjectURL(blob);
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(function () {
    document.body.removeChild(a);
    window.URL.revokeObjectURL(url);
  }, 100);
}

export function sort(orderBy, attr, asc = true) {
  let targetSort = null;
  if (orderBy === attr) {
    targetSort = "-" + attr;
  } else if (orderBy === "-" + attr) {
    targetSort = attr;
  } else {
    targetSort = asc ? attr : "-" + attr;
  }
  return targetSort;
}

export function formatSorter(orderBy, attr, asc) {
  if (orderBy === attr) {
    return (
      <IconButton size="small">
        <SortAscIcon size={24} />
      </IconButton>
    );
  } else if (orderBy === "-" + attr) {
    return (
      <IconButton size="small">
        <SortDescIcon size={24} />
      </IconButton>
    );
  } else {
    return (
      <IconButton size="small">
        <SortIcon size={24} />
      </IconButton>
    );
  }
}
