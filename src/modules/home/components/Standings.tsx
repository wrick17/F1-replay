import { useState } from "react";
import { StatusMessage, TeamChip } from "../../shared";
import type { useStandings } from "../hooks/useStandings";

const FIRST = 10;

const Table = ({
  title,
  rows,
  loading,
}: {
  title: string;
  rows: {
    id: string;
    position: number;
    name: string;
    team?: string;
    colour: string;
    points: number;
  }[];
  loading: boolean;
}) => {
  const [all, setAll] = useState(false);
  if (!loading && !rows.length) return null;
  return (
    <div>
      <h2 className="site-heading">{title}</h2>
      <table className="site-table">
        <thead className="sr-only">
          <tr>
            <th>Position</th>
            <th>Name</th>
            <th>Points</th>
          </tr>
        </thead>
        <tbody>
          {loading
            ? Array.from({ length: FIRST }, (_, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: placeholder rows never move
                <tr key={index}>
                  <td colSpan={3}>
                    <span className="site-skeleton h-5" />
                  </td>
                </tr>
              ))
            : rows.slice(0, all ? undefined : FIRST + 1).map((row) => (
                <tr key={row.id}>
                  <td className="site-muted w-9">{row.position}</td>
                  <td>
                    <span className="flex items-center gap-2.5 font-medium">
                      <TeamChip colour={row.colour} />
                      {row.name}
                      {row.team && (
                        <span className="site-muted ml-auto text-[15px] font-normal">
                          {row.team}
                        </span>
                      )}
                    </span>
                  </td>
                  <td className="num w-16 font-semibold">{row.points}</td>
                </tr>
              ))}
        </tbody>
      </table>
      {!loading && rows.length > FIRST + 1 && (
        <button type="button" className="site-button mt-4" onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show all ${rows.length}`}
        </button>
      )}
    </div>
  );
};

export const Standings = ({
  drivers,
  constructors,
  loading,
  error,
}: ReturnType<typeof useStandings>) => (
  <section id="standings" className="site-page" aria-label="Standings">
    {error || (!loading && !drivers.length && !constructors.length) ? (
      <StatusMessage
        title={error ? "Standings could not be loaded" : "No standings yet"}
        error={Boolean(error)}
      >
        {error && (
          <button type="button" className="site-button" onClick={() => location.reload()}>
            Try again
          </button>
        )}
      </StatusMessage>
    ) : (
      <div className="home-standings">
        <Table title="Drivers" rows={drivers} loading={loading && !drivers.length} />
        <Table title="Constructors" rows={constructors} loading={loading && !constructors.length} />
      </div>
    )}
  </section>
);
