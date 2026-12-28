import { type ReactNode, useEffect } from "react";
import { HOME_PATH, OPS_CACHE_PATH } from "../../app/routing";

type SitePageProps = {
  /** Browser tab title, without the site name. */
  title?: string;
  /** Beside the logo, such as SeasonSelect. */
  headerStart?: ReactNode;
  /** At the right end of the header. */
  headerEnd?: ReactNode;
  /** Set on pages that show map data. */
  mapCredit?: boolean;
  children: ReactNode;
};

/** Frame of every page except the replay page. Put `site-page` on a child for the page width. */
export const SitePage = ({ title, headerStart, headerEnd, mapCredit, children }: SitePageProps) => {
  useEffect(() => {
    document.title = title ? `${title} | F1 Replay` : "F1 Replay";
  }, [title]);
  return (
    <div className="site">
      <header className="site-header">
        <a href={HOME_PATH} className="site-logo">
          <img src="/logo.png" alt="F1 Replay" width={131} height={34} />
        </a>
        {headerStart}
        {headerEnd && <div className="site-header-end">{headerEnd}</div>}
      </header>
      <main className="site-main">{children}</main>
      <footer className="site-footer">
        <a href={OPS_CACHE_PATH} className="site-link">
          Archive status
        </a>
        {mapCredit && (
          <a
            href="https://www.openstreetmap.org/copyright"
            target="_blank"
            rel="noreferrer"
            className="site-link"
          >
            © OpenStreetMap contributors
          </a>
        )}
      </footer>
    </div>
  );
};

/** Shown while a page's code loads: the frame, with no text that would flash. */
export const SiteLoading = () => (
  <SitePage>
    <output className="sr-only">Loading</output>
  </SitePage>
);
