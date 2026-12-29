import fs from "fs";
import path from "path";

function pz(n) {
  return String(n).padStart(2, "0");
}

function toICSUTC(date) {
  return (
    date.getUTCFullYear() +
    pz(date.getUTCMonth() + 1) +
    pz(date.getUTCDate()) +
    "T" +
    pz(date.getUTCHours()) +
    pz(date.getUTCMinutes()) +
    pz(date.getUTCSeconds()) +
    "Z"
  );
}

function toICSLocal(date) {
  return (
    date.getFullYear() +
    pz(date.getMonth() + 1) +
    pz(date.getDate()) +
    "T" +
    pz(date.getHours()) +
    pz(date.getMinutes()) +
    pz(date.getSeconds())
  );
}

function escapeICS(text = "") {
  return String(text)
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}


// Speeldata staan als Nederlandse tijd zonder tijdzone; vergelijk ze daarom als tekst
// met de klok in Amsterdam (de server zelf draait op UTC).
function amsterdam(date) {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Amsterdam", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit"
  }).format(date).replace(" ", "T");
}

// Gespeeld: twee uur na de aftrap, of de dag erna als de aftraptijd onbekend is.
// Zelfde regel als isPlayed in index.html.
function isPlayed(m) {
  return m.timeTbd
    ? m.date.slice(0, 10) < amsterdam(new Date()).slice(0, 10)
    : m.date <= amsterdam(new Date(Date.now() - 7200000));
}

// Een abonnement volgt de club: na promotie of degradatie staat die in de andere divisie.
// Een club moet daarvoor in beide bestanden dezelfde id houden. Links van de site bevatten
// alleen de club; in oudere abonnementen staat ook de divisie van toen (comp).
const LEVELS = {
  eredivisie: ["eredivisie", "kkd"],
  kkd: ["kkd", "eredivisie"],
  vrouwen: ["vrouwen"]
};

function readCompetition(comp) {
  return JSON.parse(fs.readFileSync(path.join(process.cwd(), `${comp}.json`), "utf8"));
}

// Staat de club in beide divisies (het ene bestand is al bijgewerkt, het andere nog niet),
// dan telt het nieuwste seizoen; bij gelijk seizoen de divisie uit de link.
function findClub(requested, club) {
  let found = null;
  for (const comp of LEVELS[requested] ?? Object.keys(LEVELS)) {
    const data = readCompetition(comp);
    const team = data.teams.find(t => t.id === club);
    if (team && (!found || data.competition.season > found.data.competition.season)) {
      found = { comp, data, team };
    }
  }
  return found;
}

function buildICS(matches, calendarName, titleSuffix = "") {

  const nowStamp = toICSUTC(new Date());

  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Voetbalkalender//NL",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${escapeICS(calendarName)}`,
    "X-WR-TIMEZONE:Europe/Amsterdam",
    // Vraag agenda-apps om een abonnement regelmatig te verversen.
    "REFRESH-INTERVAL;VALUE=DURATION:PT6H",
    "X-PUBLISHED-TTL:PT6H"
  ];

  matches.forEach(m => {

    const start = new Date(m.date);
    const end = new Date(start.getTime() + 7200000);

    // Aftraptijd nog niet bekend: hele-dag-afspraak in plaats van 00:00.
    const day = toICSLocal(start).slice(0, 8);
    const nextDay = toICSLocal(new Date(start.getTime() + 86400000)).slice(0, 8);
    const when = m.timeTbd
      ? [`DTSTART;VALUE=DATE:${day}`, `DTEND;VALUE=DATE:${nextDay}`]
      : [
          `DTSTART;TZID=Europe/Amsterdam:${toICSLocal(start)}`,
          `DTEND;TZID=Europe/Amsterdam:${toICSLocal(end)}`
        ];

    lines.push(
      "BEGIN:VEVENT",
      // UID hangt niet af van de datum: bij een verzette wedstrijd verschuift
      // de bestaande afspraak in plaats van dat er een dubbele bijkomt.
      `UID:${m.uid}@voetbalkalender.nl`,
      `DTSTAMP:${nowStamp}`,
      ...when,
      `SUMMARY:${escapeICS(`${m.home} - ${m.away}${titleSuffix}`)}`,
      `DESCRIPTION:${escapeICS(m.competition)}`
    );

    if (m.venue) {
      lines.push(`LOCATION:${escapeICS(m.venue)}`);
    }

    lines.push("END:VEVENT");
  });

  lines.push("END:VCALENDAR");

  return lines.join("\r\n");
}

export default async function handler(req, res) {

  const {
    comp: requested,
    club,
    filter = "all",
    dl
  } = req.query;

  if (!club) {
    return res.status(400).send("Missing parameters");
  }

  if (requested && !Object.hasOwn(LEVELS, requested)) {
    return res.status(404).send("Competition not found");
  }

  const found = findClub(requested, club);

  if (!found) {
    return res.status(404).send("Club not found");
  }

  const { comp, data, team } = found;

  const teamName = id =>
    data.teams.find(t => t.id === id)?.name || id;

  // Wedstrijden tussen dezelfde twee clubs (thuis) nummeren voor een stabiele UID.
  const seen = {};

  const matches = data.fixtures
    .filter(f => f.homeTeam === club || f.awayTeam === club)
    .map(f => {
      const pair = `${f.homeTeam}-${f.awayTeam}`;
      seen[pair] = (seen[pair] || 0) + 1;
      return {
        uid: `${comp}-${data.competition.season.replace("/", "")}-${pair}-${seen[pair]}`,
        date: f.date,
        home: teamName(f.homeTeam),
        away: teamName(f.awayTeam),
        competition: f.competition,
        venue: f.venue || "",
        timeTbd: !!f.timeTbd,
        isHome: f.homeTeam === club
      };
    })
    .filter(m => filter !== "home" || m.isHome)
    // Pas na het nummeren filteren, anders verschuiven de UID's.
    .filter(m => !isPlayed(m));

  // Veel clubs spelen in beide eredivisies onder dezelfde naam. Zelfde regel als clubLabel in index.html.
  const women = comp === "vrouwen";
  const label = team.name + (women ? " Vrouwen" : "");
  const calendarName = filter === "home"
    ? `${label} Thuiswedstrijden`
    : `${label} Speelschema`;

  const ics = buildICS(matches, calendarName, women ? " (vrouwen)" : "");

  res.setHeader("Content-Type", "text/calendar; charset=utf-8");

  // Agenda-apps halen dit regelmatig op; Vercel's CDN vangt herhaalde verzoeken een uur af.
  res.setHeader("Cache-Control", "public, s-maxage=3600, stale-while-revalidate=86400");

  // ?dl=1 → als bestand downloaden; anders inline (voor abonnementen).
  res.setHeader(
    "Content-Disposition",
    `${dl ? "attachment" : "inline"}; filename="${calendarName.replace(/[^\w .-]/g, "")}.ics"`
  );

  return res.status(200).send(ics);
}
