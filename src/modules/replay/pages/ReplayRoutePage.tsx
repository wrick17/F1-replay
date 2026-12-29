import { useEffect, useState } from "react";
import { getReplayRouteParams } from "../../../app/routing";
import { SiteLoading, SitePage, StatusMessage } from "../../shared";
import { resolveLatestReplaySelection } from "../services/replayRoute.service";
import { ReplayPage } from "./ReplayPage";

export const ReplayRoutePage = () => {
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

  return <ReplayPage />;
};
