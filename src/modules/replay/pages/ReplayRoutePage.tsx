import { useEffect, useState } from "react";
import { getReplayRouteParams } from "../../../app/routing";
import { SiteLoading, SitePage, StatusMessage } from "../../shared";
import { resolveLatestReplaySelection } from "../services/replayRoute.service";
import { ReplayPage } from "./ReplayPage";

// Read before the latest race or session selector replaces the URL.
function readReplayDevMode() {
  const flag = new URLSearchParams(window.location.search).get("dev");
  const key = "f1-replay-dev";
  try {
    if (flag === "1") localStorage.setItem(key, "1");
    if (flag === "0") localStorage.removeItem(key);
    return localStorage.getItem(key) === "1";
  } catch {
    return flag === "1";
  }
}

export const ReplayRoutePage = () => {
  const [dev] = useState(readReplayDevMode);
  const [ready, setReady] = useState(() => getReplayRouteParams(window.location.pathname) !== null);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);

  useEffect(() => {
    if (ready) {
      return;
    }
    let cancelled = false;

    const bootstrap = async () => {
      try {
        const selection = await resolveLatestReplaySelection();
        if (!cancelled) {
          if (!selection) {
            setBootstrapError("No archived replays are available yet.");
          } else {
            window.history.replaceState({}, "", selection.href);
          }
        }
      } catch (error) {
        if (!cancelled) {
          setBootstrapError(error instanceof Error ? error.message : "Failed to load replay");
        }
      } finally {
        if (!cancelled) {
          setReady(true);
        }
      }
    };

    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, [ready]);

  if (!ready) return <SiteLoading />;
  if (bootstrapError) {
    return (
      <SitePage>
        <div className="site-page">
          <StatusMessage title="The latest replay could not open" error>
            <p>{bootstrapError}</p>
            <button type="button" className="site-button" onClick={() => window.location.reload()}>
              Try again
            </button>
          </StatusMessage>
        </div>
      </SitePage>
    );
  }

  return <ReplayPage dev={dev} />;
};
