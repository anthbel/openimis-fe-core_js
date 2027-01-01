import { baseApiUrl } from "../actions";
import { EXPORT_FILE_FORMATS } from "../constants";
import { openBlob } from "./api";
import { askToReload, isPageUserSignedIn } from "./signedInUser";

/**
 * Returns the function that downloads the export. It may be dispatched or called on its own. Once the user of the
 * page is no longer the one signed in to the browser, it asks for nothing and opens the reload prompt.
 */
export function downloadExport(export_file, filename, fileFormat = EXPORT_FILE_FORMATS.csv) {
  var url = new URL(`${window.location.origin}${baseApiUrl}/core/fetch_export?export=${export_file}`);
  return () => {
    if (!isPageUserSignedIn()) {
      askToReload();
      return;
    }
    fetch(url)
      .then((response) => {
        return response.blob();
      })
      .then((blob) => openBlob(blob, filename, fileFormat))
      .catch((error) => {
        console.error("Export failed, reason: ", error);
      });
  };
}
