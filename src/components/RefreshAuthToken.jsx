import { useRef, useEffect } from "react";
import { useAuthentication } from "../helpers/hooks";
import { isPageUserSignedIn } from "../helpers/signedInUser";

const RefreshAuthToken = () => {
  const auth = useAuthentication();
  const intervalRef = useRef();

  useEffect(() => {
    if (auth.isAuthenticated) {
      // Refresh the token every 2 minutes, without opening the reload prompt when the page's user has changed.
      intervalRef.current = setInterval(() => isPageUserSignedIn() && auth.refresh(), 2 * 60 * 1000);
    }

    return () => {
      clearTimeout(intervalRef.current);
    };
  }, [auth.isAuthenticated]);

  return null;
};

export default RefreshAuthToken;
