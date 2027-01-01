import { getLocalStorage, removeLocalStorage, setLocalStorage } from "./useLocalStorage";

// Identifier of the user signed in to the browser, shared by its tabs; absent while nobody is signed in.
export const SIGNED_IN_USER_KEY = "signedInUser";

// Identifier of the user this page runs as; null until the server has named one. Impersonation leaves it alone.
let pageUser = null;

export const getSignedInUser = () => getLocalStorage(SIGNED_IN_USER_KEY);

/**
 * Runs the page as `userId` and records that user as the one signed in. `known` is the record read before the
 * server was asked: when it has changed since, another tab signed in or out meanwhile and its record stands.
 */
export function setPageUser(userId, known = getSignedInUser()) {
  pageUser = userId ?? null;
  if (!pageUser || getSignedInUser() !== known) return;
  setLocalStorage(SIGNED_IN_USER_KEY, pageUser);
  // A browser that stores nothing has no record to compare the page with.
  if (getSignedInUser() !== pageUser) pageUser = null;
}

/**
 * Records the user the server names as the one signed in, for a sign-in made outside the frontend, which leaves
 * no record. A record another tab changed meanwhile stands.
 */
export function recordSignedInUser(userId) {
  if (isPageUserSignedIn()) setLocalStorage(SIGNED_IN_USER_KEY, userId);
}

/**
 * Removes the record while a sign-in is under way: the browser takes the new user's cookie before this page
 * knows who it names. Returns the function that puts the record back when the sign-in is refused.
 */
export function beginSignIn() {
  const previous = getSignedInUser();
  pageUser = null;
  removeLocalStorage(SIGNED_IN_USER_KEY);
  return () => {
    if (previous && !getSignedInUser()) setLocalStorage(SIGNED_IN_USER_KEY, previous);
  };
}

export const isPageUserSignedIn = () => !pageUser || getSignedInUser() === pageUser;

/** Opens the reload prompt when the user of the page has changed, for code that has no `dispatch`. */
export const askToReload = () => window.dispatchEvent(new StorageEvent("storage", { key: SIGNED_IN_USER_KEY }));

export const isAnotherUserSignedIn = () => !isPageUserSignedIn() && Boolean(getSignedInUser());
