import React, { useEffect } from "react";
import { useDispatch, useSelector } from "react-redux";

import { checkSignedInUser, dismissSignedInUserChange } from "../../actions";
import { MODULE_NAME } from "../../constants";
import { useTranslations } from "../../helpers/i18n";
import { SIGNED_IN_USER_KEY } from "../../helpers/signedInUser";
import ConfirmDialog from "./ConfirmDialog";

/**
 * Asks to reload a page whose user is no longer the one signed in to the browser. Opens when another tab signs
 * out or signs another user in, or when the page tries to send a request; closes when the page's user is back.
 */
const SignedInUserDialog = () => {
  const dispatch = useDispatch();
  const changed = useSelector((state) => state.core.signedInUserChanged);
  const { formatMessage } = useTranslations(MODULE_NAME);

  useEffect(() => {
    // The browser sends `storage` for the changes of other tabs, with a null key when the storage was cleared;
    // askToReload() sends it for this page.
    const onStorage = ({ key }) => {
      if (key === null || key === SIGNED_IN_USER_KEY) dispatch(checkSignedInUser());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [dispatch]);

  return (
    <ConfirmDialog
      confirm={
        changed
          ? { title: formatMessage("signedInUserChanged.title"), message: formatMessage("signedInUserChanged.message") }
          : null
      }
      onConfirm={(reload) => (reload ? window.location.reload() : dispatch(dismissSignedInUserChange()))}
    />
  );
};

export default SignedInUserDialog;
