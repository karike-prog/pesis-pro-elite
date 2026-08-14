/**
 * netlify/functions/matches.js
 *
 * Pesis Pro Elite API-adapteri.
 *
 * Käyttää Pesistulokset.fi:n uutta /matches-list -rajapintaa.
 * Palauttaa frontendille edelleen muodon:
 *   { ok: true, data: [match, ...] }
 *
 * Tärkeää:
 * - Ei suodata phase/group-arvoja pois -> playoffit tulevat mukaan.
 * - Käyttää browser-tyylisiä headereita, koska API voi palauttaa 403:n
 *   tavalliselle Node/Netlify fetchille.
 * - Hakee oletuksena kauden ottelupäivät kauden alusta valittuun päivään,
 *   jotta app.js:n buildStats saa historiaa ennusteita varten.
 */

const DEFAULT_SEASON = "2026";
const API_BASE = "https://api.pesistulokset.fi/api/v1/public";
const API_KEY = "wRX0tTke3DZ8RLKAMntjZ81LwgNQuSN9";

const SEASON_START_MONTH = "04";
const SEASON_START_DAY = "01";
const MAX_DATE_REQUESTS = 170;
const DATE_FETCH_CONCURRENCY = 6;
const CACHE_TTL_MS = 60 * 1000;

const memoryCache = new Map();

function jsonResponse(statusCode, body, cacheSeconds = 30) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": `public, max-age=${cacheSeconds}`
    },
    body: JSON.stringify(body)
  };
}

function todayFi() {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Helsinki",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

function normalizeDateOnly(value) {
  if (!value) return null;

  const text = String(value).trim();
  const direct = text.match(/^(\d{4}-\d{2}-\d{2})/);
  if (direct) return direct[1];

  const date = new Date(text);
  if (Number.isNaN(date.getTime())) return null;

  return date.toISOString().slice(0, 10);
}

function addDaysIso(dateString, days) {
  const date = new Date(`${dateString}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function generateDateRange(startDate, endDate) {
  const dates = [];
  let current = normalizeDateOnly(startDate);
  const end = normalizeDateOnly(endDate);

  if (!current || !end || current > end) return dates;

  while (current <= end) {
    dates.push(current);
    current = addDaysIso(current, 1);
  }

  return dates;
}

function firstDefined(...values) {
  return values.find(value =>
    value !== undefined &&
    value !== null &&
    value !== ""
  );
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function normalizeText(value) {
  return String(value || "")
    .trim()
    .toLowerCase();
}


function normalizeForTeamFilter(value) {
  return normalizeText(value)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function isEastWestTeam(team) {
  if (!team || typeof team !== "object") return false;

  const text = [
    team.name,
    team.shorthand,
    team.three_letters,
    team.slug
  ]
    .map(normalizeForTeamFilter)
    .join(" ");

  return (
    text.includes("ita,") ||
    text.includes("lansi,") ||
    text.includes("ita miehet") ||
    text.includes("lansi miehet") ||
    text.includes("ita naiset") ||
    text.includes("lansi naiset") ||
    text === "ita" ||
    text === "lansi"
  );
}

function isEastWestMatch(match) {
  const metaText = [
    match?.seasonSeries?.name,
    match?.groupName,
    match?.phaseName,
    match?.group?.name,
    match?.phase?.name
  ]
    .map(normalizeForTeamFilter)
    .join(" ");

  return (
    isEastWestTeam(match?.home) ||
    isEastWestTeam(match?.away) ||
    metaText.includes("ita-lansi") ||
    metaText.includes("ita lansi")
  );
}

function buildMatchesListUrl(date, apiKeyParamName = "apikey") {
  const url = new URL(`${API_BASE}/matches-list`);
  url.searchParams.set("date", date);
  url.searchParams.set(apiKeyParamName, API_KEY);
  return url.toString();
}

async function fetchText(url) {
  const response = await fetch(url, {
    method: "GET",
    headers: {
      "Accept": "application/json, text/plain, */*",
      "Accept-Language": "fi-FI,fi;q=0.9,en-US;q=0.8,en;q=0.7",
      "Origin": "https://www.pesistulokset.fi",
      "Referer": "https://www.pesistulokset.fi/",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36"
    }
  });

  const text = await response.text();

  return {
    ok: response.ok,
    status: response.status,
    statusText: response.statusText,
    contentType: response.headers.get("content-type") || "",
    url: response.url,
    text
  };
}

function parseJsonOrThrow(fetchResult) {
  const trimmed = String(fetchResult.text || "").trim();

  if (!trimmed) {
    throw new Error(
      `Tyhjä vastaus Pesistulokset APIsta, status ${fetchResult.status}`
    );
  }

  if (trimmed.startsWith("<")) {
    throw new Error(
      `Pesistulokset API palautti HTML:ää, status ${fetchResult.status}: ` +
      trimmed.slice(0, 160)
    );
  }

  try {
    return JSON.parse(trimmed);
  } catch (error) {
    throw new Error(
      `Pesistulokset API ei palauttanut kelvollista JSONia, status ${fetchResult.status}: ` +
      trimmed.slice(0, 160)
    );
  }
}

async function fetchMatchesForDate(date) {
  /*
   * Kokeillaan ensin normaalia apikey-parametria.
   * Jos API palauttaa 403:n, kokeillaan varalta myös yleiset
   * vaihtoehtoiset avainparametrien nimet. Tämä ei yleensä ole tarpeen,
   * mutta tekee adapterista kestävämmän.
   */
  const keyParamNames = ["apikey", "apiKey", "api_key"];
  const attempts = [];

  for (const keyParamName of keyParamNames) {
    const url = buildMatchesListUrl(date, keyParamName);
    const result = await fetchText(url);
    attempts.push({
      keyParamName,
      status: result.status,
      contentType: result.contentType,
      preview: String(result.text || "").slice(0, 120)
    });

    if (result.ok) {
      const data = parseJsonOrThrow(result);
      return {
        ok: true,
        date,
        data,
        attempts
      };
    }

    /* Jos vastaus ei ole 401/403, uusi avainparametri ei todennäköisesti auta. */
    if (result.status !== 401 && result.status !== 403) {
      break;
    }
  }

  return {
    ok: false,
    date,
    error: `matches-list epäonnistui päivälle ${date}`,
    attempts,
    data: []
  };
}

function getBlocks(payload) {
  if (Array.isArray(payload)) return payload;
  if (Array.isArray(payload?.data)) return payload.data;
  if (Array.isArray(payload?.items)) return payload.items;
  if (Array.isArray(payload?.series)) return payload.series;
  return [];
}

function blockMatchesWantedSeries(block, wantedLevel, wantedSeries) {
  const levelName = normalizeText(block?.level?.name);
  const seriesName = normalizeText(block?.series?.name);
  const seasonSeriesName = normalizeText(block?.seasonSeries?.name);

  const wantedLevelName = normalizeText(wantedLevel);
  const wantedSeriesName = normalizeText(wantedSeries);

  const levelOk =
    !wantedLevelName ||
    levelName === wantedLevelName ||
    seasonSeriesName.includes(wantedLevelName);

  const seriesOk =
    !wantedSeriesName ||
    seriesName === wantedSeriesName ||
    (wantedSeriesName === "miehet" && seasonSeriesName.includes("miesten")) ||
    (wantedSeriesName === "naiset" && seasonSeriesName.includes("naisten"));

  return levelOk && seriesOk;
}

function normalizeTeam(team) {
  if (!team || typeof team !== "object") return team || null;

  return {
    ...team,
    id: firstDefined(team.id, team.team_id, team.teamId),
    name: firstDefined(team.name, team.team_name, team.teamName, ""),
    shorthand: firstDefined(
      team.shorthand,
      team.shortName,
      team.short_name,
      team.name,
      ""
    ),
    three_letters: firstDefined(
      team.three_letters,
      team.threeLetters,
      team.three_letter,
      ""
    )
  };
}

function normalizeResult(result) {
  if (!result || typeof result !== "object") return null;

  const oldDetails = result.details || {};

  const details = {
    ...oldDetails,
    periods_home: firstDefined(oldDetails.periods_home, result.periods_home, 0),
    periods_away: firstDefined(oldDetails.periods_away, result.periods_away, 0),
    runs_home_first_period: firstDefined(oldDetails.runs_home_first_period, result.runs_home_first_period, 0),
    runs_away_first_period: firstDefined(oldDetails.runs_away_first_period, result.runs_away_first_period, 0),
    runs_home_second_period: firstDefined(oldDetails.runs_home_second_period, result.runs_home_second_period, 0),
    runs_away_second_period: firstDefined(oldDetails.runs_away_second_period, result.runs_away_second_period, 0),
    runs_home_super_inning: firstDefined(oldDetails.runs_home_super_inning, result.runs_home_super_inning, 0),
    runs_away_super_inning: firstDefined(oldDetails.runs_away_super_inning, result.runs_away_super_inning, 0),
    runs_home_scoring_contest: firstDefined(oldDetails.runs_home_scoring_contest, result.runs_home_scoring_contest, 0),
    runs_away_scoring_contest: firstDefined(oldDetails.runs_away_scoring_contest, result.runs_away_scoring_contest, 0),
    super_inning_is_not_played: firstDefined(oldDetails.super_inning_is_not_played, result.super_inning_is_not_played, false)
  };

  return {
    ...result,
    details,
    result_string: firstDefined(result.result_string, result.resultString, ""),
    result_string_periods: firstDefined(result.result_string_periods, result.resultStringPeriods, "")
  };
}

function normalizeLiveResult(liveResult) {
  if (!liveResult || typeof liveResult !== "object") return liveResult || null;

  return {
    ...liveResult,
    periods: liveResult.periods || { home: 0, away: 0 },
    runs: Array.isArray(liveResult.runs) ? liveResult.runs : [],
    finished: Boolean(liveResult.finished)
  };
}

function normalizeMatch(match, block, groupBlock) {
  const group = groupBlock?.group || null;
  const phase = groupBlock?.phase || null;

  return {
    ...match,
    id: firstDefined(match.id, match.match_id, match.matchId),
    date: firstDefined(match.date, match.start_time, match.startTime, match.match_date),
    home: normalizeTeam(match.home),
    away: normalizeTeam(match.away),
    result: normalizeResult(match.result),
    liveResult: normalizeLiveResult(match.liveResult),
    stadium: match.stadium || null,
    seasonSeries: block?.seasonSeries || null,
    organizer: block?.organizer || null,
    level: block?.level || null,
    season: block?.season || null,
    series: block?.series || null,
    region: block?.region || null,
    group,
    phase,
    groupName: group?.name || null,
    phaseName: phase?.name || null,
    isPlayoff: Boolean(
      group?.settings?.playoff ||
      match?.matchSeriesGroup ||
      normalizeText(phase?.name).includes("pudotus") ||
      normalizeText(group?.name).includes("pudotus")
    )
  };
}

function flattenMatches(payload, { level, series }) {
  const matches = [];

  for (const block of getBlocks(payload)) {
    if (!blockMatchesWantedSeries(block, level, series)) continue;

    for (const groupBlock of asArray(block.groups)) {
      for (const match of asArray(groupBlock.matches)) {
        const normalized = normalizeMatch(match, block, groupBlock);
        if (normalized?.id && !isEastWestMatch(normalized)) {
          matches.push(normalized);
        }
      }
    }
  }

  return matches;
}

function dedupeAndSort(matches) {
  const byId = new Map();

  for (const match of matches) {
    if (!match?.id) continue;
    byId.set(String(match.id), match);
  }

  return [...byId.values()].sort((a, b) => {
    const ad = new Date(a.date || 0).getTime();
    const bd = new Date(b.date || 0).getTime();
    if (ad !== bd) return ad - bd;
    return String(a.id).localeCompare(String(b.id));
  });
}

async function mapWithConcurrency(items, concurrency, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await mapper(items[currentIndex], currentIndex);
    }
  }

  await Promise.all(
    Array.from(
      { length: Math.min(concurrency, items.length) },
      worker
    )
  );

  return results;
}

function createDateList({ season, targetDate, dayOnly }) {
  if (dayOnly) return [targetDate];

  const startDate = `${season}-${SEASON_START_MONTH}-${SEASON_START_DAY}`;

  return generateDateRange(startDate, targetDate)
    .slice(-MAX_DATE_REQUESTS);
}

exports.handler = async function handler(event) {
  if (event.httpMethod === "OPTIONS") {
    return jsonResponse(200, { ok: true }, 0);
  }

  if (event.httpMethod !== "GET") {
    return jsonResponse(405, { ok: false, error: "Vain GET on sallittu" }, 0);
  }

  const q = event.queryStringParameters || {};

  const season = String(q.season || DEFAULT_SEASON);
  const level = q.level || "Superpesis";
  const series = q.series || "Miehet";
  const targetDate = normalizeDateOnly(q.date) || todayFi();

  /*
   * dayOnly=1 on nopea testimoodi. Sovellus ei käytä sitä normaalisti.
   * Selainosoitteessa voit siis testata nopeasti:
   * /api/matches?level=Superpesis&series=Naiset&date=2026-08-11&dayOnly=1
   */
  const dayOnly = q.dayOnly === "1" || q.dayOnly === "true";

  const cacheKey = [season, level, series, targetDate, dayOnly ? "day" : "season"].join("|");
  const cached = memoryCache.get(cacheKey);

  if (cached && Date.now() - cached.time < CACHE_TTL_MS) {
    return jsonResponse(200, cached.body, 30);
  }

  const dates = createDateList({ season, targetDate, dayOnly });

  const datePayloads = await mapWithConcurrency(
    dates,
    DATE_FETCH_CONCURRENCY,
    async date => fetchMatchesForDate(date)
  );

  const targetPayload = datePayloads.find(payload => payload.date === targetDate);

  if (!targetPayload?.ok) {
    return jsonResponse(502, {
      ok: false,
      source: "pesistulokset-matches-list",
      season,
      level,
      series,
      date: targetDate,
      error: "Valitun päivän matches-list-haku epäonnistui.",
      attempts: targetPayload?.attempts || [],
      hint: "Jos attempts-kohdassa näkyy status 403, Pesistulokset API torjuu paikallisen serverihaun. Silloin seuraava korjaus on proxy-headerien tai Netlify-ympäristön tarkistus."
    }, 0);
  }

  const allMatches = [];

  for (const payload of datePayloads) {
    if (!payload?.ok) continue;
    allMatches.push(...flattenMatches(payload.data, { level, series }));
  }

  const data = dedupeAndSort(allMatches);
  const failedDates = datePayloads.filter(payload => !payload?.ok);

  const body = {
    ok: true,
    source: "pesistulokset-matches-list",
    season,
    level,
    series,
    date: targetDate,
    dateCount: dates.length,
    failedDateCount: failedDates.length,
    dataCount: data.length,
    data
  };

  memoryCache.set(cacheKey, {
    time: Date.now(),
    body
  });

  return jsonResponse(200, body, 30);
};
