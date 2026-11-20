// Haalt het speelschema op bij een voetbal-API en werkt de competitie-JSON's bij.
//
// Gebruik:
//   FOOTBALL_DATA_KEY=... node scripts/update-fixtures.mjs            # schrijft wijzigingen weg
//   FOOTBALL_DATA_KEY=... node scripts/update-fixtures.mjs --dry-run  # toont alleen wat er zou veranderen
//
// Configuratie staat in scripts/fixtures-config.json, per competitie:
//   source   – "football-data" (football-data.org), "api-football" (api-football.com)
//              of null (handmatig bijhouden, script slaat hem over)
//   code     – football-data.org competitiecode, bijv. "DED" voor de Eredivisie
//   leagueId / leagueNames – API-Football league (id vast, of zoeken op naam)
//   aliases  – { "Teamnaam volgens API": "team-id in onze JSON" } voor namen die niet vanzelf matchen
//
// Het script schrijft niets weg voor een competitie als er iets niet klopt
// (API-fout, onbekend team, veel minder wedstrijden dan nu). Het eindigt dan met exitcode 1.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, "scripts/fixtures-config.json"), "utf8"));
const TIMEZONE = CONFIG.timezone;
const DRY_RUN = process.argv.includes("--dry-run");

// Minimaal aandeel van het huidige aantal wedstrijden (zelfde seizoen) dat terug moet komen.
const MIN_RATIO = 0.9;

// ─── bronnen ────────────────────────────────────────────────────────────────
// Elke bron geeft een lijst { date (lokale tijd, "YYYY-MM-DDTHH:MM:SS"), home: [namen], away: [namen],
// venue, status: "ok" | "tbd" (tijd nog niet bekend) | "skip" (afgelast / uitgesteld) }.

function requireKey(envName) {
  const key = process.env[envName];
  if (!key) throw new Error(`${envName} ontbreekt`);
  return key;
}

async function getJson(url, headers) {
  const res = await fetch(url, { headers });
  let body = null;
  try {
    body = await res.json();
  } catch {}
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status} ${body?.message || ""}`.trim());
  return body;
}

// UTC-tijd → lokale tijd in Amsterdam, als "YYYY-MM-DDTHH:MM:SS".
function toLocal(utc) {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: TIMEZONE,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hourCycle: "h23",
  }).format(new Date(utc)).replace(" ", "T");
}

const SOURCES = {
  // https://docs.football-data.org — gratis versie bevat o.a. de Eredivisie (DED).
  async "football-data"(comp, season) {
    const key = requireKey("FOOTBALL_DATA_KEY");
    const body = await getJson(
      `https://api.football-data.org/v4/competitions/${comp.code}/matches?season=${season}`,
      { "X-Auth-Token": key }
    );
    const status = {
      TIMED: "ok", // datum en tijd vastgesteld
      SCHEDULED: "tbd", // datum bekend, aftraptijd nog niet
      POSTPONED: "skip",
      CANCELLED: "skip",
    };
    return body.matches.map(m => ({
      date: toLocal(m.utcDate),
      home: [m.homeTeam.name, m.homeTeam.shortName].filter(Boolean),
      away: [m.awayTeam.name, m.awayTeam.shortName].filter(Boolean),
      venue: m.venue || "",
      status: status[m.status] || "ok", // gespeeld / bezig: tijd staat vast
    }));
  },

  // https://www.api-football.com — gratis versie geeft alleen oude seizoenen.
  async "api-football"(comp, season) {
    const key = requireKey("API_FOOTBALL_KEY");
    const call = async (endpoint, params) => {
      const body = await getJson(
        `https://v3.football.api-sports.io/${endpoint}?${new URLSearchParams(params)}`,
        { "x-apisports-key": key }
      );
      if (body.errors && Object.keys(body.errors).length) {
        throw new Error(`${endpoint}: ${JSON.stringify(body.errors)}`);
      }
      return body.response;
    };

    let leagueId = comp.leagueId;
    if (!leagueId) {
      const leagues = await call("leagues", { country: "Netherlands" });
      const wanted = comp.leagueNames.map(normalize);
      const hits = leagues.filter(l => wanted.includes(normalize(l.league.name)));
      if (hits.length !== 1) {
        throw new Error(
          `kon league niet eenduidig vinden voor ${comp.leagueNames.join("/")} (${hits.length} treffers). ` +
            `Zet "leagueId" in fixtures-config.json. Beschikbaar: ` +
            leagues.map(l => `${l.league.id}: ${l.league.name}`).join(", ")
        );
      }
      leagueId = hits[0].league.id;
    }

    const status = { TBD: "tbd", PST: "skip", CANC: "skip" };
    const fixtures = await call("fixtures", { league: leagueId, season, timezone: TIMEZONE });
    return fixtures.map(r => ({
      // API geeft "2026-08-07T20:00:00+02:00"; wij bewaren lokale tijd zonder offset.
      date: r.fixture.date.slice(0, 19),
      home: [r.teams.home.name],
      away: [r.teams.away.name],
      venue: r.fixture.venue?.name || "",
      status: status[r.fixture.status?.short] || "ok",
    }));
  },
};

// ─── teamnamen koppelen ─────────────────────────────────────────────────────

const DROP_TOKENS = new Set(["fc", "afc", "sc", "sbv", "bv", "w", "women", "vrouwen", "jc"]);

function normalize(name) {
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// Teamnaam → woorden zonder ruis als "FC" of "W" (vrouwenteams).
function tokens(name) {
  return normalize(name)
    .split(" ")
    .filter(t => t && !DROP_TOKENS.has(t));
}

function makeMatcher(teams, aliases) {
  const ours = teams.map(t => ({ id: t.id, tokens: tokens(t.name) }));
  const aliasMap = new Map(Object.entries(aliases).map(([k, v]) => [tokens(k).join(" "), v]));
  const subset = (a, b) => a.length && a.every(t => b.includes(t));

  const matchOne = apiName => {
    const key = tokens(apiName);
    const joined = key.join(" ");
    if (aliasMap.has(joined)) return aliasMap.get(joined);

    const exact = ours.filter(t => t.tokens.join(" ") === joined);
    if (exact.length === 1) return exact[0].id;

    // "PSV Eindhoven" ↔ "PSV", "Heracles" ↔ "Heracles Almelo": de ene naam bevat de andere volledig.
    const loose = ours.filter(t => subset(t.tokens, key) || subset(key, t.tokens));
    if (loose.length === 1) return loose[0].id;

    return null;
  };

  // Probeer elke naam die de bron geeft (volledige naam, korte naam).
  return names => {
    for (const n of names) {
      const id = matchOne(n);
      if (id) return id;
    }
    return null;
  };
}

// Meest gebruikte stadion per thuisclub in de huidige data, zodat de stadionnamen gelijk blijven.
function homeVenues(fixtures) {
  const counts = {};
  for (const f of fixtures) {
    if (!f.venue) continue;
    counts[f.homeTeam] ??= {};
    counts[f.homeTeam][f.venue] = (counts[f.homeTeam][f.venue] || 0) + 1;
  }
  return Object.fromEntries(
    Object.entries(counts).map(([team, v]) => [team, Object.entries(v).sort((a, b) => b[1] - a[1])[0][0]])
  );
}

// ─── bijwerken ──────────────────────────────────────────────────────────────

async function updateCompetition(comp) {
  if (!comp.source) {
    console.log(`${comp.file}: handmatig, overgeslagen`);
    return;
  }
  const fetchSource = SOURCES[comp.source];
  if (!fetchSource) throw new Error(`onbekende source "${comp.source}"`);

  const file = path.join(ROOT, comp.file);
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  const season = Number(process.env.SEASON || data.competition.season.slice(0, 4));

  const raw = await fetchSource(comp, season);

  const match = makeMatcher(data.teams, comp.aliases || {});
  const venues = homeVenues(data.fixtures);
  const unknown = new Set();

  const fixtures = [];
  for (const r of raw) {
    if (r.status === "skip") continue;
    const homeTeam = match(r.home);
    const awayTeam = match(r.away);
    if (!homeTeam) unknown.add(r.home[0]);
    if (!awayTeam) unknown.add(r.away[0]);
    if (!homeTeam || !awayTeam) continue;

    const fixture = {
      date: r.date,
      homeTeam,
      awayTeam,
      competition: data.competition.name,
      venue: venues[homeTeam] || r.venue || "",
    };
    if (r.status === "tbd") fixture.timeTbd = true;
    fixtures.push(fixture);
  }

  if (unknown.size) {
    throw new Error(
      `onbekende teams: ${[...unknown].map(n => `"${n}"`).join(", ")}. ` +
        `Voeg ze toe als alias in fixtures-config.json (of als team in ${comp.file}).`
    );
  }

  fixtures.sort((a, b) => a.date.localeCompare(b.date) || a.homeTeam.localeCompare(b.homeTeam));

  const sameSeason = data.fixtures.some(f => f.date.slice(0, 4) >= String(season));
  if (sameSeason && fixtures.length < data.fixtures.length * MIN_RATIO) {
    throw new Error(
      `bron gaf ${fixtures.length} wedstrijden, nu staan er ${data.fixtures.length}. ` +
        `Niet bijgewerkt (veiligheidsgrens ${MIN_RATIO * 100}%).`
    );
  }

  if (JSON.stringify(data.fixtures) === JSON.stringify(fixtures)) {
    console.log(`${comp.file}: geen wijzigingen (${fixtures.length} wedstrijden)`);
    return;
  }

  const key = f => `${f.homeTeam}|${f.awayTeam}`;
  const old = new Map(data.fixtures.map(f => [key(f), f]));
  let moved = 0, added = 0;
  for (const f of fixtures) {
    const o = old.get(key(f));
    if (!o) added++;
    else if (o.date !== f.date) moved++;
  }
  const tbd = fixtures.filter(f => f.timeTbd).length;
  console.log(
    `${comp.file}: ${data.fixtures.length} → ${fixtures.length} wedstrijden ` +
      `(${added} nieuw, ${moved} verplaatst, ${tbd} met tijd nog onbekend)` +
      (DRY_RUN ? " [dry-run, niet opgeslagen]" : "")
  );

  if (!DRY_RUN) {
    data.fixtures = fixtures;
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
  }
}

let failed = false;
for (const comp of CONFIG.competitions) {
  try {
    await updateCompetition(comp);
  } catch (err) {
    failed = true;
    console.error(`${comp.file}: ${err.message}`);
  }
}
process.exit(failed ? 1 : 0);
