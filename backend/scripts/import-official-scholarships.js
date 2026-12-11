import { randomUUID } from "node:crypto";
import { hashToken } from "../src/credentials.js";
import { createFirestoreStore } from "../src/firestore.js";

const USER_AGENT = "ScholarSetuScholarshipIndexer/1.0";
const REQUEST_DELAY_MS = Number(process.env.CRAWL_DELAY_MS || 1000);
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const SOURCES = {
  india: {
    name: "National Scholarship Portal - Government of India",
    root: "https://scholarships.gov.in",
    url: "https://scholarships.gov.in/All-Scholarships",
  },
  canada: {
    name: "EduCanada - Global Affairs Canada",
    root: "https://www.educanada.ca",
    url: "https://www.educanada.ca/scholarships-bourses/search-scholarships-rechercher-bourses.aspx?lang=eng",
    feedUrl: "https://www.educanada.ca/scholarships-bourses/assets/forms/data.json",
  },
  uk: {
    name: "Chevening - UK Foreign, Commonwealth and Development Office",
    root: "https://www.chevening.org",
    sitemapUrl: "https://www.chevening.org/wp-sitemap-posts-scholarships-1.xml",
  },
  europe: {
    name: "Erasmus Mundus Catalogue - European Education and Culture Executive Agency",
    root: "https://www.eacea.ec.europa.eu",
    url: "https://www.eacea.ec.europa.eu/scholarships/erasmus-mundus-catalogue_en",
  },
};

const store = createFirestoreStore();
const robotsCache = new Map();
const lastRequestByHost = new Map();
const runId = randomUUID();
const errors = [];

function decodeHtml(value = "") {
  return value
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;/gi, "'")
    .replace(/&#x0*27;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (_, number) => String.fromCodePoint(Number(number)))
    .replace(/&#x([0-9a-f]+);/gi, (_, number) => String.fromCodePoint(Number.parseInt(number, 16)));
}

function plainText(value = "") {
  return decodeHtml(value.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function values(value) {
  if (Array.isArray(value)) return value.map(String).map((item) => item.trim()).filter(Boolean);
  if (typeof value !== "string") return [];
  return value.split(",").map((item) => item.trim()).filter(Boolean);
}

function normalizeUrl(value, base) {
  try {
    const url = new URL(value, base);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

function robotsRulesFor(content, userAgent) {
  const groups = [];
  let group = null;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.split("#", 1)[0].trim();
    if (!line) continue;
    const separator = line.indexOf(":");
    if (separator < 0) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (key === "user-agent") {
      if (!group || group.hasRules) {
        group = { agents: [], rules: [], hasRules: false };
        groups.push(group);
      }
      group.agents.push(value.toLowerCase());
    } else if ((key === "allow" || key === "disallow") && group) {
      group.hasRules = true;
      if (value) group.rules.push({ allow: key === "allow", path: value });
    } else if (key === "crawl-delay" && group) {
      group.hasRules = true;
      const delay = Number(value);
      if (Number.isFinite(delay) && delay >= 0) group.delay = delay * 1000;
    }
  }

  const specific = groups.filter((item) => item.agents.includes(userAgent.toLowerCase()));
  const selected = specific.length ? specific : groups.filter((item) => item.agents.includes("*"));
  return {
    rules: selected.flatMap((item) => item.rules),
    delay: Math.max(0, ...selected.map((item) => item.delay || 0)),
  };
}

function robotsDecision(rules, path) {
  let winner = null;
  for (const rule of rules) {
    const escaped = rule.path
      .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\$$/, "$");
    if (!new RegExp(`^${escaped}`).test(path)) continue;
    if (!winner || rule.path.length > winner.path.length
      || (rule.path.length === winner.path.length && rule.allow)) {
      winner = rule;
    }
  }
  return winner ? winner.allow : true;
}

async function getRobots(root) {
  const origin = new URL(root).origin;
  if (robotsCache.has(origin)) return robotsCache.get(origin);
  const response = await fetch(`${origin}/robots.txt`, {
    headers: { "User-Agent": USER_AGENT, Accept: "text/plain,*/*;q=0.1" },
    signal: AbortSignal.timeout(15000),
    redirect: "follow",
  });
  if (response.status === 404) {
    const rules = { rules: [], delay: 0 };
    robotsCache.set(origin, rules);
    return rules;
  }
  if (!response.ok) throw new Error(`Could not check robots.txt for ${origin} (HTTP ${response.status}).`);
  const text = await response.text();
  const rules = robotsRulesFor(text, USER_AGENT);
  robotsCache.set(origin, rules);
  return rules;
}

async function politeWait(host, robotsDelay) {
  const previous = lastRequestByHost.get(host) || 0;
  const wait = Math.max(REQUEST_DELAY_MS, robotsDelay) - (Date.now() - previous);
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  lastRequestByHost.set(host, Date.now());
}

async function fetchOfficial(url, source) {
  const normalized = normalizeUrl(url, source.root);
  if (!normalized || new URL(normalized).hostname !== new URL(source.root).hostname) {
    throw new Error(`Refusing a non-HTTPS or off-domain URL: ${url}`);
  }
  const parsed = new URL(normalized);
  const robots = await getRobots(source.root);
  if (!robotsDecision(robots.rules, `${parsed.pathname}${parsed.search}`)) {
    throw new Error(`Robots policy disallows ${parsed.pathname} on ${parsed.hostname}.`);
  }
  await politeWait(parsed.hostname, robots.delay);
  const response = await fetch(normalized, {
    headers: { "User-Agent": USER_AGENT, Accept: "text/html,application/json,application/xml,text/plain;q=0.9,*/*;q=0.1" },
    signal: AbortSignal.timeout(30000),
    redirect: "follow",
  });
  if (!response.ok) throw new Error(`Official source returned HTTP ${response.status}: ${normalized}`);
  const text = await response.text();
  if (Buffer.byteLength(text) > MAX_RESPONSE_BYTES) {
    throw new Error(`Official source exceeded the ${MAX_RESPONSE_BYTES}-byte response limit: ${normalized}`);
  }
  const finalUrl = new URL(response.url);
  if (finalUrl.protocol !== "https:" || finalUrl.hostname !== new URL(source.root).hostname) {
    throw new Error(`Official source redirected off-domain: ${normalized}`);
  }
  return text;
}

function makeDiscovery(source, sourceKey, record) {
  const identity = `${record.sourceUrl}:${record.applicationUrl || ""}:${record.title}`;
  const id = hashToken(`scholarsetu:official-discovery:${sourceKey}:${identity}`);
  const now = new Date().toISOString();
  return {
    id,
    ...record,
    state: "pending_review",
    verificationStatus: "unknown",
    source: {
      name: source.name,
      url: record.sourceUrl,
    },
    discoveredAt: now,
    crawler: {
      name: USER_AGENT,
      runId,
      importedAt: now,
    },
  };
}

function extractIndiaSchemes(html) {
  const cards = [...html.matchAll(/<div class="row mb-4 border-1 border-bottom">([\s\S]*?)(?=<div class="row mb-4 border-1 border-bottom">|$)/gi)];
  const records = [];
  for (const [, card] of cards) {
    const heading = [...card.matchAll(/<h6>\s*([^<]+)\s*<\/h6>/gi)]
      .map((match) => plainText(match[1]))
      .find((text) => text && !/^by\s+/i.test(text));
    if (!heading || /academic year/i.test(heading)) continue;

    const text = plainText(card);
    const deadlineMatch = text.match(/Student Application\s*(Open till|Closed on)\s*:\s*(\d{2})-(\d{2})-(\d{4})/i);
    const openMatch = text.match(/Scheme\s*Open from\s*:\s*(\d{2})-(\d{2})-(\d{4})/i);
    const specMatch = card.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*>\s*Specifications\s*<\/a>/i);
    const faqMatch = card.match(/<a\b[^>]*href=["']([^"']+)["'][^>]*>\s*FAQ\s*<\/a>/i);
    const toIso = (match) => match ? `${match[4]}-${match[3]}-${match[2]}` : null;
    const schemeType = /\(Welfare Based Scheme\)/i.test(heading)
      ? "welfare_based"
      : /\(Merit Based Scheme\)/i.test(heading)
        ? "merit_based"
        : "other";
    const documents = [];
    for (const [label, match] of [["Official guidelines", specMatch], ["Official FAQ", faqMatch]]) {
      const url = match ? normalizeUrl(match[1], SOURCES.india.root) : null;
      if (url && !url.endsWith("/null")) documents.push({ name: label, url });
    }
    records.push(makeDiscovery(SOURCES.india, "india-nsp", {
      title: heading,
      provider: "Government of India",
      summary: "Listed on India's National Scholarship Portal. Confirm the full eligibility rules and application dates in the linked official scheme documents.",
      type: schemeType,
      country: "India",
      sourceUrl: SOURCES.india.url,
      applicationUrl: "https://scholarships.gov.in/Students",
      criteria: {
        country: "India",
        schemeCategory: schemeType,
        guidelinesUrl: documents.find((item) => item.name === "Official guidelines")?.url || null,
        age: "Not stated in the directory listing; review official guidelines.",
      },
      documents,
      dates: {
        opensAt: toIso(openMatch),
        deadline: toIso(deadlineMatch),
        deadlineStatus: deadlineMatch?.[1]?.toLowerCase() || null,
      },
    }));
  }
  return records;
}

async function collectErasmus() {
  const firstUrl = `${SOURCES.europe.url}?page=0`;
  const firstPage = await fetchOfficial(firstUrl, SOURCES.europe);
  const total = Number(firstPage.match(/Projects\s*\((\d+)\)/i)?.[1] || 20);
  const pageCount = Math.min(50, Math.max(1, Math.ceil(total / 20)));
  const programs = new Map();
  const addPage = (html) => {
    for (const match of html.matchAll(/<a\b([^>]*\bdata-ecl-title-link\b[^>]*)>([\s\S]*?)<\/a>/gi)) {
      const href = match[1].match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1];
      const url = href ? normalizeUrl(href, SOURCES.europe.root) : null;
      const title = plainText(match[2]);
      if (url && title) programs.set(url, { url, title });
    }
  };
  addPage(firstPage);
  for (let page = 1; page < pageCount; page += 1) {
    addPage(await fetchOfficial(`${SOURCES.europe.url}?page=${page}`, SOURCES.europe));
  }
  return [...programs.values()].map((program) => makeDiscovery(SOURCES.europe, "erasmus-mundus", {
    title: program.title,
    provider: "Erasmus Mundus programme consortium",
    summary: "Listed in the European Commission's Erasmus Mundus catalogue. Scholarship availability varies by programme and must be confirmed with the official programme website.",
    type: "international_joint_masters",
    educationLevels: ["Master's"],
    sourceUrl: SOURCES.europe.url,
    applicationUrl: program.url,
    criteria: {
      educationLevel: "Master's",
      citizenship: "Applicants from around the world; confirm the individual programme requirements.",
      age: "No age requirement was stated in the catalogue listing.",
    },
  }));
}

function collectEduCanada(data) {
  const grouped = new Map();
  for (const item of data.data || []) {
    const html = String(item.program || "");
    const href = html.match(/<a\b[^>]*href=["']([^"']+)["']/i)?.[1];
    const url = href ? normalizeUrl(href, SOURCES.canada.root) : null;
    const title = plainText(html);
    if (!url || !title) continue;
    const existing = grouped.get(url) || {
      title,
      url,
      provider: item.organization || "See official programme provider",
      citizenship: new Set(),
      profiles: new Set(),
      countries: new Set(),
    };
    values(item.citizenship).forEach((value) => existing.citizenship.add(value));
    values(item.profile).forEach((value) => existing.profiles.add(value));
    values(item.country).forEach((value) => existing.countries.add(value));
    grouped.set(url, existing);
  }
  return [...grouped.values()].map((program) => makeDiscovery(SOURCES.canada, "educanada", {
    title: program.title,
    provider: program.provider,
    summary: "Listed in the Government of Canada's official scholarship search. Confirm current eligibility, funding, and deadlines with the programme provider.",
    type: "canadian_government_catalogue",
    sourceUrl: SOURCES.canada.url,
    applicationUrl: program.url,
    criteria: {
      citizenship: [...program.citizenship].sort(),
      applicantProfile: [...program.profiles].sort(),
      eligibleStudyCountries: [...program.countries].sort(),
      age: "Not included in the catalogue feed; verify with the programme provider.",
    },
  }));
}

function countryName(slug) {
  return decodeURIComponent(slug)
    .split("-")
    .map((part) => part ? `${part[0].toUpperCase()}${part.slice(1)}` : part)
    .join(" ");
}

function collectChevening(xml) {
  const records = [];
  for (const [, block] of xml.matchAll(/<url>([\s\S]*?)<\/url>/gi)) {
    const location = block.match(/<loc>([\s\S]*?)<\/loc>/i)?.[1];
    if (!location) continue;
    const url = normalizeUrl(decodeHtml(location), SOURCES.uk.root);
    if (!url) continue;
    const parsed = new URL(url);
    const match = parsed.pathname.match(/^\/scholarship\/([^/]+)\/?$/i);
    if (!match) continue;
    const country = countryName(match[1]);
    const lastModified = block.match(/<lastmod>([^<]+)<\/lastmod>/i)?.[1] || null;
    records.push(makeDiscovery(SOURCES.uk, "chevening-country-pages", {
      title: `Chevening Scholarship - ${country}`,
      provider: "UK Foreign, Commonwealth and Development Office",
      summary: "Country-specific Chevening scholarship page listed in the official UK Government programme sitemap. Check the page for current cycle dates and eligibility.",
      type: "uk_government_international_scholarship",
      country,
      sourceUrl: url,
      applicationUrl: url,
      criteria: {
        applicantCountry: country,
        studyCountry: "United Kingdom",
        educationLevel: "One-year master's; confirm current award details on the official page.",
        age: "No age requirement was verified from the country page during discovery.",
      },
      sourceLastModified: lastModified,
    }));
  }
  return records;
}

async function collectSources() {
  const records = [];
  const sourceResults = [];

  try {
    const html = await fetchOfficial(SOURCES.india.url, SOURCES.india);
    const items = extractIndiaSchemes(html);
    records.push(...items);
    sourceResults.push({ source: SOURCES.india.name, discovered: items.length });
  } catch (error) {
    errors.push({ source: SOURCES.india.name, message: error.message });
  }

  try {
    const json = await fetchOfficial(SOURCES.canada.feedUrl, SOURCES.canada);
    const items = collectEduCanada(JSON.parse(json));
    records.push(...items);
    sourceResults.push({ source: SOURCES.canada.name, discovered: items.length });
  } catch (error) {
    errors.push({ source: SOURCES.canada.name, message: error.message });
  }

  try {
    const xml = await fetchOfficial(SOURCES.uk.sitemapUrl, SOURCES.uk);
    const items = collectChevening(xml);
    records.push(...items);
    sourceResults.push({ source: SOURCES.uk.name, discovered: items.length });
  } catch (error) {
    errors.push({ source: SOURCES.uk.name, message: error.message });
  }

  try {
    const items = await collectErasmus();
    records.push(...items);
    sourceResults.push({ source: SOURCES.europe.name, discovered: items.length });
  } catch (error) {
    errors.push({ source: SOURCES.europe.name, message: error.message });
  }

  return { records, sourceResults };
}

async function main() {
  const { records, sourceResults } = await collectSources();
  const [existingDiscoveries, existingScholarships, existingSources] = await Promise.all([
    store.list("discoveries"),
    store.list("scholarships"),
    store.list("sources"),
  ]);
  const existingIds = new Set([
    ...existingDiscoveries.map((item) => item.id),
    ...existingScholarships.map((item) => item.id),
  ]);
  const uniqueRecords = [...new Map(records.map((item) => [item.id, item])).values()];
  const newRecords = uniqueRecords.filter((item) => !existingIds.has(item.id));
  await store.setMany("discoveries", newRecords);

  const existingSourceIds = new Set(existingSources.map((item) => item.id));
  const sourceDefinitions = Object.values(SOURCES).map((source) => {
    const result = sourceResults.find((item) => item.source === source.name);
    const error = errors.find((item) => item.source === source.name);
    const id = hashToken(`scholarsetu:source:${source.root}`);
    const existing = existingSources.find((item) => item.id === id);
    return {
      id,
      name: source.name,
      type: "official_scholarship_catalogue",
      baseUrl: source.root,
      enabled: true,
      lastCrawlAt: new Date().toISOString(),
      lastSuccess: result ? new Date().toISOString() : existing?.lastSuccess || null,
      lastError: error?.message || null,
      lastDiscoveredCount: result?.discovered ?? existing?.lastDiscoveredCount ?? 0,
    };
  });
  await store.setMany("sources", sourceDefinitions.filter((item) => !existingSourceIds.has(item.id)));
  await Promise.all(sourceDefinitions
    .filter((item) => existingSourceIds.has(item.id))
    .map((item) => store.update("sources", item.id, {
      lastCrawlAt: item.lastCrawlAt,
      lastSuccess: item.lastSuccess,
      lastError: item.lastError,
      lastDiscoveredCount: item.lastDiscoveredCount,
    })));

  const summary = {
    runId,
    sourceResults,
    discovered: uniqueRecords.length,
    inserted: newRecords.length,
    alreadyPresent: uniqueRecords.length - newRecords.length,
    pendingReview: newRecords.length,
    sourceErrors: errors,
    note: "Records are stored as pending_review discoveries. No records are published or treated as verified.",
  };
  console.log(JSON.stringify(summary, null, 2));
  if (errors.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
