import React, { useEffect } from "react";
import { useIntl } from "react-intl";
import { useDispatch } from "react-redux";

import { coreAlert } from "../actions";
import { useHistory } from "../helpers/history";
import { useModulesManager } from "../helpers/modules";
import { onLogout, redirectToSamlLogout } from "../helpers/utils";

const LogoutPage = () => {
  const history = useHistory();
  const dispatch = useDispatch();
  const modulesManager = useModulesManager();
  const intl = useIntl();

  useEffect(() => {
    const performLogout = async () => {
      const mPassLogout = modulesManager.getConf("fe-core", "LogoutButton.showMPassProvider", false);
      if (mPassLogout) {
        redirectToSamlLogout();
      } else {
        const succeeded = await onLogout(dispatch);
        if (!succeeded) {
          // The local state is cleared regardless, so the app looks signed out
          // while the browser may still hold the session's cookies. The default
          // texts serve the languages that do not translate these keys.
          dispatch(
            coreAlert(
              intl.formatMessage({ id: "core.logoutIncomplete.title", defaultMessage: "Sign-out not confirmed" }),
              intl.formatMessage({
                id: "core.logoutIncomplete.message",
                defaultMessage:
                  "The server did not confirm the sign-out: reloading the page may open your account again. " +
                  "If other people use this computer, delete the cookies of this site.",
              }),
            ),
          );
        }
        history.push("/");
      }
    };
    performLogout();
  }, [dispatch, history, modulesManager]);

  return null;
};

export default LogoutPage;
