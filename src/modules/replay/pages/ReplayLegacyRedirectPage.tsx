import { useEffect, useState } from "react";
import { buildReplayHref, HOME_PATH, readLegacyReplayRoute } from "../../../app/routing";
import { SitePage, StatusMessage } from "../../shared";

export const ReplayLegacyRedirectPage = () => {
  const [invalid, setInvalid] = useState(false);

  useEffect(() => {
    const selection = readLegacyReplayRoute(window.location.search);
    if (!selection) {
      setInvalid(true);
      return;
    }

    const nextHref = buildReplayHref(selection.year, selection.round, selection.sessionType);
    const dev = new URLSearchParams(window.location.search).get("dev");
    window.location.replace(dev === "1" || dev === "0" ? `${nextHref}?dev=${dev}` : nextHref);
  }, []);

  return (
    <SitePage title={invalid ? "No replay" : "Opening replay"}>
      <div className="site-page">
        {invalid ? (
          <StatusMessage title="This link does not lead to a replay" error>
            <a href={HOME_PATH} className="site-button">
              Choose a race
            </a>
          </StatusMessage>
        ) : (
          <output className="site-muted">Opening the replay…</output>
        )}
      </div>
    </SitePage>
  );
};
