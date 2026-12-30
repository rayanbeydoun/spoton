import { createServiceClient } from "@/lib/supabase/admin";
import {
  competitions,
  fetchMatches,
  mapStatus,
  roundNumber,
  type FdMatch,
} from "@/lib/football";
import { scoreEntry } from "@/lib/scoring";
import { effectiveDeadline, type GameweekStatus } from "@/lib/types";

export type SyncResult = {
  gameweeks: number;
  fixtures: number;
  scored: number;
};

/**
 * Sync every configured competition (FOOTBALL_COMPETITION, e.g. "WC,PL") for the
 * season, then (re)score predictions for finished matches. Runs with the service
 * role, so it bypasses RLS. Safe to run repeatedly.
 */
export async function syncSeason(season: number): Promise<SyncResult> {
  let gameweeks = 0;
  let fixtures = 0;
  for (const competition of competitions()) {
    const r = await syncCompetition(season, competition);
    gameweeks += r.gameweeks;
    fixtures += r.fixtures;
  }
  const scored = await scoreFinishedFixtures(season);
  return { gameweeks, fixtures, scored };
}

async function syncCompetition(
  season: number,
  competition: string,
): Promise<{ gameweeks: number; fixtures: number }> {
  const supabase = createServiceClient();
  const matches = (await fetchMatches(season, competition)).filter(
    (m) => roundNumber(m) != null,
  );

  // 1. Group by round (matchday, or cup stage) and upsert gameweeks
  //    (deadline = earliest kickoff in the round).
  const byMatchday = new Map<number, FdMatch[]>();
  for (const m of matches) {
    const round = roundNumber(m)!;
    const list = byMatchday.get(round) ?? [];
    list.push(m);
    byMatchday.set(round, list);
  }

  const gwRows = [...byMatchday.entries()].map(([number, ms]) => {
    const deadline = ms.reduce(
      (min, m) => (m.utcDate < min ? m.utcDate : min),
      ms[0].utcDate,
    );
    const statuses = ms.map((m) => mapStatus(m.status));
    const status: GameweekStatus = statuses.some(
      (s) => s === "live" || s === "paused",
    )
      ? "live"
      : statuses.every((s) => s === "finished" || s === "postponed")
        ? "finished"
        : "upcoming";
    return { season, competition, number, deadline, status };
  });

  if (gwRows.length) {
    const { error } = await supabase
      .from("gameweeks")
      .upsert(gwRows, { onConflict: "competition,season,number" });
    if (error) throw new Error(`gameweeks upsert: ${error.message}`);
  }

  // Resolve round number -> gameweek id for fixture rows.
  const { data: gws, error: gwErr } = await supabase
    .from("gameweeks")
    .select("id, number")
    .eq("season", season)
    .eq("competition", competition);
  if (gwErr) throw new Error(`gameweeks read: ${gwErr.message}`);
  const gwId = new Map<number, string>((gws ?? []).map((g) => [g.number, g.id]));

  // Fixtures an admin set by hand — never let the (sometimes stale) feed overwrite
  // their result. The provider's free tier can lag real matches by hours.
  const { data: locked } = await supabase
    .from("fixtures")
    .select("external_id")
    .eq("manual_override", true)
    .not("external_id", "is", null);
  const lockedExternalIds = new Set((locked ?? []).map((r) => r.external_id as number));

  // 2. Upsert fixtures by external_id (skipping admin-overridden ones).
  const fixtureRows = matches
    .filter((m) => !lockedExternalIds.has(m.id))
    .map((m) => ({
      external_id: m.id,
      gameweek_id: gwId.get(roundNumber(m)!)!,
      // Cup knockout fixtures have no teams until they're decided — show TBD.
      home_team: m.homeTeam.shortName || m.homeTeam.name || "TBD",
      away_team: m.awayTeam.shortName || m.awayTeam.name || "TBD",
      home_crest: m.homeTeam.crest ?? null,
      away_crest: m.awayTeam.crest ?? null,
      kickoff: m.utcDate,
      status: mapStatus(m.status),
      home_score: m.score.fullTime.home,
      away_score: m.score.fullTime.away,
    }));

  if (fixtureRows.length) {
    const { error } = await supabase
      .from("fixtures")
      .upsert(fixtureRows, { onConflict: "external_id" });
    if (error) throw new Error(`fixtures upsert: ${error.message}`);
  }

  return { gameweeks: gwRows.length, fixtures: fixtureRows.length };
}

/**
 * Recompute `predictions.points` for every finished fixture in the season.
 * Idempotent: only writes rows whose points actually changed.
 */
export async function scoreFinishedFixtures(season: number): Promise<number> {
  const supabase = createServiceClient();

  const { data: gws } = await supabase
    .from("gameweeks")
    .select("id, deadline, reopen_until")
    .eq("season", season);
  const gwIds = (gws ?? []).map((g) => g.id);
  if (!gwIds.length) return 0;
  // Use the reopen-aware cut-off so picks made in an admin-reopened window count.
  const deadlineByGw = new Map(
    (gws ?? []).map((g) => [
      g.id,
      effectiveDeadline(g as { deadline: string | null; reopen_until: string | null }),
    ]),
  );

  const { data: fixtures } = await supabase
    .from("fixtures")
    .select("id, gameweek_id, home_score, away_score")
    .in("gameweek_id", gwIds)
    .eq("status", "finished")
    .not("home_score", "is", null)
    .not("away_score", "is", null);
  if (!fixtures?.length) return 0;

  const resultById = new Map(
    fixtures.map((f) => [f.id, { home: f.home_score as number, away: f.away_score as number }]),
  );
  const gwByFixture = new Map(fixtures.map((f) => [f.id, f.gameweek_id as string]));

  // Fetch every prediction, paging past PostgREST's 1000-row cap — a full season
  // holds thousands of picks. We score only those on finished fixtures below.
  type PredRow = {
    id: string;
    fixture_id: string;
    home_pred: number;
    away_pred: number;
    points: number | null;
    submitted_at: string;
  };
  const preds: PredRow[] = [];
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from("predictions")
      .select("id, fixture_id, home_pred, away_pred, points, submitted_at")
      .order("id", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`predictions read: ${error.message}`);
    if (!data?.length) break;
    preds.push(...(data as PredRow[]));
    if (data.length < PAGE) break;
  }
  if (!preds.length) return 0;

  let updated = 0;
  for (const p of preds) {
    const result = resultById.get(p.fixture_id);
    if (!result) continue; // fixture isn't finished (or has no score)
    const deadline = deadlineByGw.get(gwByFixture.get(p.fixture_id)!);
    if (!deadline) continue;
    const pts = scoreEntry(
      { home: p.home_pred, away: p.away_pred, submittedAt: p.submitted_at },
      deadline,
      result,
    );
    if (pts != null && pts !== p.points) {
      const { error } = await supabase
        .from("predictions")
        .update({ points: pts })
        .eq("id", p.id);
      if (!error) updated++;
    }
  }
  return updated;
}
