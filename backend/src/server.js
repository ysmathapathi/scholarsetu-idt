import { createServer as createHttpServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { getAuth as getFirebaseAuth } from "firebase-admin/auth";
import { hashPassword, hashToken, verifyPassword } from "./credentials.js";
import { createFirestoreStore } from "./firestore.js";

const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 1024 * 1024;
const LOGIN_MAX_FAILED_ATTEMPTS = 20;
const LOGIN_ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_TRACKED_KEYS = 10_000;
const APPLICATION_STATUSES = new Set([
  "interested",
  "preparing_documents",
  "ready_to_apply",
  "applied",
  "awaiting_result",
  "awarded",
  "not_selected",
  "withdrawn",
]);
const PROFILE_FIELDS = new Set([
  "fullName",
  "domicileState",
  "educationLevel",
  "institution",
  "course",
  "studyYear",
  "qualifyingExam",
  "qualifyingExamYear",
  "marks",
  "gradingType",
  "annualFamilyIncome",
]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function jsonResponse(response, status, data, headers = {}) {
  const body = JSON.stringify(data);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  response.end(body);
}

function parseCookies(header = "") {
  return Object.fromEntries(header.split(";").map((part) => {
    const index = part.indexOf("=");
    if (index < 0) return ["", ""];
    const key = part.slice(0, index).trim();
    try {
      return [key, decodeURIComponent(part.slice(index + 1).trim())];
    } catch {
      return [key, ""];
    }
  }).filter(([key]) => key));
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "Request body is too large.");
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || Array.isArray(value) || typeof value !== "object") {
      throw new HttpError(400, "A JSON object is required.");
    }
    return value;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "Request body must contain valid JSON.");
  }
}

function decodeSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, "Invalid URL parameter.");
  }
}

function normalizeEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function validEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function normalizeComparableText(value) {
  return String(value || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function parseFamilyIncome(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value !== "string") return null;
  const normalized = value.trim().replace(/₹/g, "").replace(/,/g, "");
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return null;
  const income = Number(normalized);
  return Number.isFinite(income) && income >= 0 ? income : null;
}

function normalizeEducationLevel(value) {
  const normalized = normalizeComparableText(value);
  if (["ug", "undergraduate"].includes(normalized)) return "undergraduate";
  if (["pg", "postgraduate", "masters"].includes(normalized)) return "postgraduate";
  if (["highschool", "secondary", "highersecondary"].includes(normalized)) return "highschool";
  if (normalized === "diploma") return "diploma";
  if (["doctoral", "doctorate", "phd"].includes(normalized)) return "doctoral";
  return null;
}

function isEmptyRule(value) {
  return value == null
    || (typeof value === "string" && !value.trim())
    || (Array.isArray(value) && value.length === 0);
}

function isPublicRecord(record) {
  return record.status === "published" || record.status === "closed";
}

function publicRecord(record) {
  const opensAt = record.dates?.opensAt || record.dates?.opens_at || record.opensAt || record.opens_at;
  const deadline = record.dates?.deadline || record.deadline;
  const today = new Date().toISOString().slice(0, 10);
  const status = record.status === "closed" || (deadline && deadline < today)
    ? "closed"
    : opensAt && opensAt > today
      ? "upcoming"
      : "open";
  return { ...record, status, publicationStatus: record.status };
}

function toUser(user, profile = {}) {
  const profileComplete = ["domicileState", "educationLevel", "course", "studyYear"]
    .every((field) => String(profile[field] || "").trim());
  return {
    id: user.id,
    name: user.name,
    fullName: user.name,
    email: user.email,
    role: user.role,
    profileComplete,
    profile_complete: profileComplete,
  };
}

async function getProfile(store, userId) {
  const profile = await store.get("profiles", userId);
  return profile || {};
}

async function findScholarship(store, id) {
  return store.get("scholarships", id);
}

async function publicScholarships(store) {
  return (await store.list("scholarships")).filter(isPublicRecord);
}

function matchScholarship(scholarship, profile) {
  const criteria = scholarship.criteria || scholarship.eligibilityCriteria || scholarship.eligibility_criteria || {};
  const satisfiedCriteria = [];
  const failedCriteria = [];
  const missingCriteria = [];
  let hasUncheckableRule = false;
  const checkedAliases = new Set([
    "educationLevel", "educationLevels", "education_levels",
    "domicileState", "states", "state",
    "course", "courses",
    "maxFamilyIncome", "annualFamilyIncomeMax", "incomeMax",
  ]);
  const informationalRules = new Set(["schemeCategory", "guidelinesUrl"]);
  const checks = [
    { key: "educationLevel", aliases: ["educationLevel", "educationLevels", "education_levels"], topLevel: ["educationLevels", "education_levels"] },
    { key: "domicileState", aliases: ["domicileState", "states", "state"], topLevel: ["states"] },
    { key: "course", aliases: ["course", "courses"], topLevel: ["courses"] },
    { key: "annualFamilyIncome", aliases: ["maxFamilyIncome", "annualFamilyIncomeMax", "incomeMax"], topLevel: ["maxFamilyIncome", "annualFamilyIncomeMax", "incomeMax"] },
  ];

  for (const check of checks) {
    const criterionKey = check.aliases.find((key) => criteria[key] !== undefined && criteria[key] !== null)
      || check.topLevel?.find((key) => scholarship[key] !== undefined && scholarship[key] !== null);
    if (!criterionKey) continue;
    const expected = criteria[criterionKey] ?? scholarship[criterionKey];
    if (Array.isArray(expected) && !expected.length) continue;
    if (isEmptyRule(expected)) continue;

    const values = (Array.isArray(expected) ? expected : [expected]).filter((value) => !isEmptyRule(value));
    if (!values.length) continue;
    const isIncome = check.key === "annualFamilyIncome";
    if (check.key === "domicileState"
      && values.some((value) => normalizeComparableText(value) === "allindia")) {
      continue;
    }

    const expectedIncome = parseFamilyIncome(expected);
    if (isIncome && expectedIncome === null) {
      hasUncheckableRule = true;
      missingCriteria.push({
        field: criterionKey,
        message: `The recorded ${criterionKey} rule cannot be checked automatically.`,
      });
      continue;
    }
    const expectedEducationLevels = check.key === "educationLevel"
      ? values.map(normalizeEducationLevel)
      : [];
    if (check.key === "educationLevel" && expectedEducationLevels.some((value) => !value)) {
      hasUncheckableRule = true;
      missingCriteria.push({
        field: criterionKey,
        message: `The recorded ${criterionKey} rule cannot be checked automatically; confirm "${values.join(", ")}" with the provider.`,
      });
      continue;
    }
    if (!isIncome && values.some((value) => typeof value !== "string" && typeof value !== "number")) {
      hasUncheckableRule = true;
      missingCriteria.push({
        field: criterionKey,
        message: `The recorded ${criterionKey} rule cannot be checked automatically.`,
      });
      continue;
    }

    const actual = profile[check.key];
    if (actual === undefined || actual === null || String(actual).trim() === "") {
      missingCriteria.push({ field: check.key, message: "Add this detail to your profile to compare the recorded requirement." });
      continue;
    }

    const actualIncome = parseFamilyIncome(actual);
    if (isIncome && actualIncome === null) {
      missingCriteria.push({ field: check.key, message: "Add a valid annual family income to compare the recorded requirement." });
      continue;
    }

    const actualEducationLevel = check.key === "educationLevel" ? normalizeEducationLevel(actual) : null;
    if (check.key === "educationLevel" && !actualEducationLevel) {
      hasUncheckableRule = true;
      missingCriteria.push({
        field: check.key,
        message: "Your recorded education level cannot be matched to the available options.",
      });
      continue;
    }

    const matched = isIncome
      ? actualIncome <= expectedIncome
      : check.key === "educationLevel"
        ? expectedEducationLevels.includes(actualEducationLevel)
        : values.some((value) => normalizeComparableText(actual) === normalizeComparableText(value));
    const item = {
      field: check.key,
      message: isIncome ? `Recorded maximum: ${expected}.` : `Recorded requirement: ${values.join(", ")}.`,
    };
    (matched ? satisfiedCriteria : failedCriteria).push(item);
  }

  for (const [key, value] of Object.entries(criteria)) {
    if (checkedAliases.has(key) || informationalRules.has(key) || isEmptyRule(value)) continue;
    hasUncheckableRule = true;
    missingCriteria.push({
      field: key,
      message: `The recorded ${key} rule cannot be checked automatically; confirm it with the provider.`,
    });
  }

  let status = "needs_review";
  if (failedCriteria.length) status = "not_eligible";
  else if (hasUncheckableRule) status = "needs_review";
  else if (missingCriteria.length) status = "needs_more_information";
  else if (satisfiedCriteria.length) status = "eligible";

  const deadline = scholarship.dates?.deadline || scholarship.deadline;
  if (deadline && deadline < new Date().toISOString().slice(0, 10) && status === "eligible") {
    status = "needs_review";
    missingCriteria.push({ field: "deadline", message: "The recorded deadline has passed; confirm the current opportunity with its provider." });
  }

  return {
    id: scholarship.id,
    scholarshipId: scholarship.id,
    title: scholarship.title,
    provider: scholarship.provider,
    status,
    explanation: status === "eligible"
      ? "Your recorded profile matches the available criteria. Confirm current requirements with the provider."
      : status === "not_eligible"
        ? "One or more recorded criteria do not match your profile."
        : status === "needs_more_information"
          ? "Add the missing profile information to complete this comparison."
          : missingCriteria.length
            ? `Could not verify these recorded rules: ${missingCriteria.map((item) => item.field).join(", ")}. Confirm them with the provider.`
            : "The recorded criteria are incomplete or require confirmation.",
    satisfiedCriteria,
    failedCriteria,
    missingCriteria,
    deadline,
    source: scholarship.source,
  };
}

function createApplicationId(userId, scholarshipId) {
  return hashToken(`${userId}:${scholarshipId}`);
}

function validApplicationStatus(status) {
  return APPLICATION_STATUSES.has(status);
}

function makeAuditEntry(admin, action, record, changeSummary, reason = "") {
  return {
    id: randomUUID(),
    admin: admin.name,
    adminId: admin.id,
    action,
    record,
    changeSummary,
    reason,
    timestamp: new Date().toISOString(),
  };
}

export function createApp({
  store,
  environment = process.env,
  verifyGoogleToken = (token) => getFirebaseAuth().verifyIdToken(token),
} = {}) {
  if (!store) throw new Error("A Firestore-backed store is required.");
  const loginAttempts = new Map();
  const configuredOrigins = (environment.FRONTEND_ORIGINS || "http://localhost:3000")
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean);
  const allowedOrigins = new Set([
    ...configuredOrigins,
    "https://fundpath-app.web.app",
    "https://fundpath-app.firebaseapp.com",
  ]);
  const routes = [];

  function route(method, pattern, handler) {
    routes.push({ method, pattern, handler });
  }

  async function authFor(request) {
    const bearer = request.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
    const cookieToken = parseCookies(request.headers.cookie).scholarsetu_access_token;
    const token = bearer || cookieToken;
    if (!token) return null;
    const session = await store.get("sessions", hashToken(token));
    if (!session) return null;
    if (session.expiresAt <= new Date().toISOString()) {
      await store.delete("sessions", hashToken(token));
      return null;
    }
    const [user, profile] = await Promise.all([
      store.get("users", session.userId),
      getProfile(store, session.userId),
    ]);
    if (!user) return null;
    return { user, profile, publicUser: toUser(user, profile), token };
  }

  function requireUser(auth) {
    if (!auth) throw new HttpError(401, "Please sign in to continue.");
    return auth;
  }

  function requireAdmin(auth) {
    requireUser(auth);
    if (auth.user.role !== "admin") throw new HttpError(403, "Administrator access is required.");
    return auth;
  }

  async function issueSession(userId) {
    const token = randomBytes(32).toString("base64url");
    const now = new Date();
    await store.create("sessions", hashToken(token), {
      userId,
      expiresAt: new Date(now.getTime() + SESSION_LIFETIME_MS).toISOString(),
      createdAt: now.toISOString(),
    });
    return token;
  }

  function authHeaders(token) {
    const secure = environment.NODE_ENV === "production" ? "; Secure" : "";
    return {
      "Set-Cookie": `scholarsetu_access_token=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_LIFETIME_MS / 1000}${secure}`,
    };
  }

  route("GET", /^\/health$/, async () => ({ status: 200, body: { status: "ok", database: "firestore" } }));

  route("POST", /^\/auth\/register$/, async ({ body }) => {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const email = normalizeEmail(body.email);
    const password = body.password;
    if (!name || name.length > 120 || !validEmail(email)) {
      throw new HttpError(400, "Enter a name and a valid email address.");
    }
    if (typeof password !== "string" || password.length < 8 || password.length > 1024 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
      throw new HttpError(400, "Use a password of at least 8 characters, including a letter and a number.");
    }
    const id = hashToken(email);
    const now = new Date().toISOString();
    const user = {
      email,
      name,
      passwordHash: await hashPassword(password),
      role: "student",
      createdAt: now,
    };
    try {
      await store.runTransaction(async (transaction) => {
        await transaction.create("users", id, user);
        await transaction.set("profiles", id, {});
      });
    } catch (error) {
      if (error.code === 6 || error.code === "already-exists" || /already exists/i.test(error.message)) {
        throw new HttpError(409, "An account with this email already exists.");
      }
      throw error;
    }
    const token = await issueSession(id);
    return { status: 201, body: { token, user: toUser({ id, ...user }) }, headers: authHeaders(token) };
  });

  route("POST", /^\/auth\/login$/, async ({ body, request }) => {
    const email = normalizeEmail(body.email);
    const attemptKey = `${request.socket.remoteAddress || "unknown"}:${email || "invalid-email"}`;
    const now = Date.now();
    for (const [key, attempts] of loginAttempts) {
      if (attempts.resetAt <= now) loginAttempts.delete(key);
    }
    const attempts = loginAttempts.get(attemptKey);
    if (attempts && attempts.resetAt > now && attempts.count >= LOGIN_MAX_FAILED_ATTEMPTS) {
      throw new HttpError(429, "Too many login attempts. Please wait before trying again.");
    }
    const user = validEmail(email) ? await store.get("users", hashToken(email)) : null;
    if (!user || typeof body.password !== "string" || body.password.length > 1024 || !await verifyPassword(body.password, user.passwordHash)) {
      const nextAttempts = {
        count: (attempts?.count || 0) + 1,
        resetAt: attempts?.resetAt || now + LOGIN_ATTEMPT_WINDOW_MS,
      };
      if (!attempts && loginAttempts.size >= LOGIN_MAX_TRACKED_KEYS) {
        loginAttempts.delete(loginAttempts.keys().next().value);
      }
      loginAttempts.set(attemptKey, nextAttempts);
      if (nextAttempts.count >= LOGIN_MAX_FAILED_ATTEMPTS) {
        throw new HttpError(429, "Too many login attempts. Please wait before trying again.");
      }
      throw new HttpError(401, "Email or password is incorrect.");
    }
    loginAttempts.delete(attemptKey);
    const profile = await getProfile(store, user.id);
    const token = await issueSession(user.id);
    return { status: 200, body: { token, user: toUser(user, profile) }, headers: authHeaders(token) };
  });

  route("POST", /^\/auth\/google$/, async ({ body }) => {
    if (typeof body.idToken !== "string" || !body.idToken.trim() || body.idToken.length > 10_000) {
      throw new HttpError(400, "A valid Google sign-in token is required.");
    }

    let decoded;
    try {
      decoded = await verifyGoogleToken(body.idToken);
    } catch (error) {
      if (typeof error?.code === "string" && error.code.startsWith("auth/")) {
        throw new HttpError(401, "Google sign-in token is invalid or expired.");
      }
      throw error;
    }
    if (decoded.firebase?.sign_in_provider !== "google.com"
      || decoded.email_verified !== true
      || !validEmail(normalizeEmail(decoded.email))) {
      throw new HttpError(401, "A verified Google account is required.");
    }

    const email = normalizeEmail(decoded.email);
    const id = hashToken(email);
    const now = new Date().toISOString();
    let user;
    await store.runTransaction(async (transaction) => {
      const existing = await transaction.get("users", id);
      if (existing?.googleUid && existing.googleUid !== decoded.uid) {
        throw new HttpError(409, "This email is already linked to another Google account.");
      }
      if (existing) {
        const existingData = { ...existing };
        delete existingData.id;
        user = { ...existingData, googleUid: decoded.uid, updatedAt: now };
        await transaction.set("users", id, user);
        return;
      }
      user = {
        email,
        name: String(decoded.name || email.split("@")[0]).trim().slice(0, 120),
        googleUid: decoded.uid,
        role: "student",
        createdAt: now,
      };
      await transaction.create("users", id, user);
      await transaction.set("profiles", id, {});
    });

    const profile = await getProfile(store, id);
    const token = await issueSession(id);
    return { status: 200, body: { token, user: toUser({ id, ...user }, profile) }, headers: authHeaders(token) };
  });

  route("GET", /^\/auth\/me$/, async ({ auth }) => {
    const session = requireUser(auth);
    return { status: 200, body: { user: session.publicUser } };
  });

  route("POST", /^\/auth\/logout$/, async ({ auth }) => {
    if (auth) await store.delete("sessions", hashToken(auth.token));
    return {
      status: 200,
      body: { ok: true },
      headers: { "Set-Cookie": "scholarsetu_access_token=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0" },
    };
  });

  route("POST", /^\/auth\/forgot-password$/, async () => {
    return {
      status: 202,
      body: { ok: true, message: "If an account matches that email, password reset instructions will be sent." },
    };
  });

  route("GET", /^\/scholarships$/, async ({ url }) => {
    let records = await publicScholarships(store);
    const query = (url.searchParams.get("q") || "").trim().toLowerCase();
    if (query) {
      records = records.filter((record) => [
        record.title, record.provider, record.summary, record.description,
        ...(record.courses || []), ...(record.educationLevels || record.education_levels || []),
        ...(record.states || []),
      ].filter(Boolean).join(" ").toLowerCase().includes(query));
    }
    const requestedStatus = url.searchParams.get("status");
    if (requestedStatus) records = records.filter((record) => publicRecord(record).status === requestedStatus);
    const sort = url.searchParams.get("sort");
    if (sort === "deadline") {
      records.sort((a, b) => String(a.dates?.deadline || a.deadline || "9999").localeCompare(String(b.dates?.deadline || b.deadline || "9999")));
    } else if (sort === "verified") {
      records.sort((a, b) => String(b.lastVerifiedAt || "").localeCompare(String(a.lastVerifiedAt || "")));
    } else if (sort === "newest") {
      records.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    }
    const total = records.length;
    const limit = Math.min(100, Math.max(1, Number.parseInt(url.searchParams.get("limit") || "12", 10) || 12));
    const page = Math.max(1, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1);
    records = records.slice((page - 1) * limit, page * limit).map(publicRecord);
    return { status: 200, body: { items: records, total, page, limit } };
  });

  route("GET", /^\/scholarships\/([^/]+)$/, async ({ match }) => {
    const record = await findScholarship(store, decodeSegment(match[1]));
    if (!record || !isPublicRecord(record)) throw new HttpError(404, "Scholarship not found.");
    return { status: 200, body: { scholarship: publicRecord(record) } };
  });

  route("GET", /^\/users\/profile$/, async ({ auth }) => {
    const session = requireUser(auth);
    return {
      status: 200,
      body: {
        profile: {
          ...session.profile,
          fullName: session.user.name,
          email: session.user.email,
          profileComplete: session.publicUser.profileComplete,
        },
      },
    };
  });

  route("PUT", /^\/users\/profile$/, async ({ auth, body }) => {
    const session = requireUser(auth);
    const next = { ...session.profile };
    for (const field of PROFILE_FIELDS) {
      if (body[field] !== undefined) {
        if (field === "annualFamilyIncome") {
          if (body[field] !== null && body[field] !== "") {
            const income = parseFamilyIncome(body[field]);
            if (income === null) throw new HttpError(400, "annualFamilyIncome must be a valid non-negative number.");
            next[field] = String(income);
          } else {
            next[field] = "";
          }
          continue;
        }
        if (typeof body[field] !== "string" && body[field] !== null) throw new HttpError(400, `${field} must be a string.`);
        next[field] = typeof body[field] === "string" ? body[field].trim().slice(0, 250) : "";
      }
    }
    if (body.fullName !== undefined) {
      if (typeof body.fullName !== "string" || !body.fullName.trim()) throw new HttpError(400, "Full name cannot be blank.");
      next.fullName = body.fullName.trim().slice(0, 120);
      session.user.name = next.fullName;
    }
    await store.runTransaction(async (transaction) => {
      if (body.fullName !== undefined) {
        await transaction.update("users", session.user.id, { name: next.fullName });
      }
      await transaction.set("profiles", session.user.id, next);
    });
    return {
      status: 200,
      body: {
        profile: {
          ...next,
          fullName: next.fullName || session.user.name,
          email: session.user.email,
          profileComplete: toUser(session.user, next).profileComplete,
        },
      },
    };
  });

  route("GET", /^\/eligibility\/results$/, async ({ auth, url }) => {
    const session = requireUser(auth);
    let results = (await publicScholarships(store)).map((record) => matchScholarship(record, session.profile));
    const status = url.searchParams.get("status");
    const scholarshipId = url.searchParams.get("scholarshipId");
    if (status) results = results.filter((item) => item.status === status);
    if (scholarshipId) results = results.filter((item) => item.scholarshipId === scholarshipId);
    return { status: 200, body: { items: results } };
  });

  route("POST", /^\/eligibility\/check$/, async ({ auth, body }) => {
    const session = requireUser(auth);
    if (typeof body.scholarshipId !== "string") throw new HttpError(400, "scholarshipId is required.");
    const record = await findScholarship(store, body.scholarshipId);
    if (!record || !isPublicRecord(record)) throw new HttpError(404, "Scholarship not found.");
    return { status: 200, body: { result: matchScholarship(record, session.profile) } };
  });

  route("GET", /^\/saved$/, async ({ auth }) => {
    const session = requireUser(auth);
    const saved = await store.query("saved_scholarships", "userId", "==", session.user.id);
    const items = (await Promise.all(saved.map((entry) => findScholarship(store, entry.scholarshipId))))
      .filter((record) => record && isPublicRecord(record))
      .map(publicRecord);
    return { status: 200, body: { items } };
  });

  route("POST", /^\/saved$/, async ({ auth, body }) => {
    const session = requireUser(auth);
    if (typeof body.scholarshipId !== "string") throw new HttpError(400, "scholarshipId is required.");
    const scholarship = await findScholarship(store, body.scholarshipId);
    if (!scholarship || !isPublicRecord(scholarship)) throw new HttpError(404, "Scholarship not found.");
    const id = hashToken(`${session.user.id}:${body.scholarshipId}`);
    await store.set("saved_scholarships", id, {
      userId: session.user.id,
      scholarshipId: body.scholarshipId,
      createdAt: new Date().toISOString(),
    });
    return { status: 201, body: { ok: true } };
  });

  route("DELETE", /^\/saved\/([^/]+)$/, async ({ auth, match }) => {
    const session = requireUser(auth);
    await store.delete("saved_scholarships", hashToken(`${session.user.id}:${decodeSegment(match[1])}`));
    return { status: 200, body: { ok: true } };
  });

  route("GET", /^\/applications$/, async ({ auth }) => {
    const session = requireUser(auth);
    const applications = await store.query("applications", "userId", "==", session.user.id);
    const items = await Promise.all(applications.map(async (application) => {
      const scholarship = await findScholarship(store, application.scholarshipId);
      if (!scholarship) return null;
      const record = publicRecord(scholarship);
      return {
        id: application.id,
        scholarshipId: application.scholarshipId,
        scholarship: record,
        title: record.title,
        status: application.status,
        deadline: record.dates?.deadline || record.deadline,
        createdAt: application.createdAt,
        updatedAt: application.updatedAt,
      };
    }));
    return { status: 200, body: { items: items.filter(Boolean) } };
  });

  route("POST", /^\/applications$/, async ({ auth, body }) => {
    const session = requireUser(auth);
    if (typeof body.scholarshipId !== "string") throw new HttpError(400, "scholarshipId is required.");
    const scholarship = await findScholarship(store, body.scholarshipId);
    if (!scholarship || !isPublicRecord(scholarship)) throw new HttpError(404, "Scholarship not found.");
    const id = createApplicationId(session.user.id, body.scholarshipId);
    const existing = await store.get("applications", id);
    const status = body.status !== undefined ? body.status : existing?.status || "interested";
    if (!validApplicationStatus(status)) throw new HttpError(400, "Application status is invalid.");
    const now = new Date().toISOString();
    await store.set("applications", id, {
      userId: session.user.id,
      scholarshipId: body.scholarshipId,
      status,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    });
    return { status: 201, body: { id, scholarshipId: body.scholarshipId, status } };
  });

  route("PUT", /^\/applications\/([^/]+)$/, async ({ auth, body, match }) => {
    const session = requireUser(auth);
    const id = decodeSegment(match[1]);
    if (!validApplicationStatus(body.status)) throw new HttpError(400, "Application status is invalid.");
    const application = await store.get("applications", id);
    if (!application || application.userId !== session.user.id) throw new HttpError(404, "Application not found.");
    await store.update("applications", id, { status: body.status, updatedAt: new Date().toISOString() });
    return { status: 200, body: { ok: true } };
  });

  route("GET", /^\/notifications$/, async ({ auth }) => {
    const session = requireUser(auth);
    const notifications = await store.query("notifications", "userId", "==", session.user.id);
    notifications.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    return { status: 200, body: { items: notifications } };
  });

  route("PUT", /^\/notifications\/read-all$/, async ({ auth }) => {
    const session = requireUser(auth);
    const notifications = await store.query("notifications", "userId", "==", session.user.id);
    await Promise.all(notifications.map((item) => store.update("notifications", item.id, { read: true })));
    return { status: 200, body: { ok: true } };
  });

  route("PUT", /^\/notifications\/([^/]+)\/read$/, async ({ auth, match }) => {
    const session = requireUser(auth);
    const id = decodeSegment(match[1]);
    const notification = await store.get("notifications", id);
    if (!notification || notification.userId !== session.user.id) throw new HttpError(404, "Notification not found.");
    await store.update("notifications", id, { read: true });
    return { status: 200, body: { ok: true } };
  });

  route("GET", /^\/dashboard$/, async ({ auth }) => {
    const session = requireUser(auth);
    const records = await publicScholarships(store);
    const matches = records.map((record) => matchScholarship(record, session.profile))
      .filter((item) => item.status === "eligible" || item.status === "needs_more_information")
      .slice(0, 4);
    const saved = (await store.query("saved_scholarships", "userId", "==", session.user.id)).length;
    const allApplications = await store.query("applications", "userId", "==", session.user.id);
    const upcoming = records.map(publicRecord)
      .filter((record) => {
        const deadline = record.dates?.deadline || record.deadline;
        return deadline && deadline >= new Date().toISOString().slice(0, 10);
      })
      .sort((a, b) => String(a.dates?.deadline || a.deadline).localeCompare(String(b.dates?.deadline || b.deadline)))
      .slice(0, 4)
      .map((record) => ({
        id: record.id,
        scholarshipId: record.id,
        title: record.title,
        deadline: record.dates?.deadline || record.deadline,
      }));
    const profileComplete = session.publicUser.profileComplete;
    return {
      status: 200,
      body: {
        summary: {
          saved,
          upcomingDeadlines: upcoming.length,
          matches: matches.length,
          applications: allApplications.length,
        },
        recommendedMatches: matches,
        upcomingDeadlinesList: upcoming,
        nextAction: profileComplete
          ? "Review your matches and confirm requirements with each provider."
          : "Complete your profile to improve your scholarship comparisons.",
        profileComplete,
      },
    };
  });

  route("POST", /^\/contact$/, async ({ body }) => {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const email = normalizeEmail(body.email);
    const message = typeof body.message === "string" ? body.message.trim() : "";
    if (!name || name.length > 120 || !validEmail(email) || message.length < 5 || message.length > 5000) {
      throw new HttpError(400, "Enter a name, valid email address, and message of 5 to 5000 characters.");
    }
    await store.create("contact_messages", randomUUID(), {
      name,
      email,
      message,
      createdAt: new Date().toISOString(),
    });
    return { status: 202, body: { ok: true, message: "Your message has been received." } };
  });

  route("GET", /^\/admin\/overview$/, async ({ auth }) => {
    requireAdmin(auth);
    const [scholarships, discoveries, auditRows, sources] = await Promise.all([
      store.list("scholarships"),
      store.list("discoveries"),
      store.list("audit_log"),
      store.list("sources"),
    ]);
    const active = scholarships.filter((record) => record.status === "published");
    const outdated = active.filter((record) => {
      const deadline = record.dates?.deadline || record.deadline;
      return record.verificationStatus === "outdated" || (deadline && deadline < new Date().toISOString().slice(0, 10));
    });
    auditRows.sort((a, b) => String(b.timestamp || "").localeCompare(String(a.timestamp || "")));
    return {
      status: 200,
      body: {
        counts: {
          activeScholarships: active.length,
          reviewNeeded: scholarships.filter((record) => record.status === "needs_review").length,
          outdatedOrExpired: outdated.length,
          discoveriesAwaitingReview: discoveries.filter((record) => record.state === "pending_review").length,
          sourceFailures: sources.filter((source) => source.lastError || source.last_error).length,
        },
        recentUpdates: auditRows.slice(0, 10).map((row) => ({
          timestamp: row.timestamp,
          action: row.action,
          record: row.record,
          admin: row.admin,
        })),
      },
    };
  });

  route("GET", /^\/admin\/scholarships$/, async ({ auth, url }) => {
    requireAdmin(auth);
    let records = await store.list("scholarships");
    records.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
    const query = (url.searchParams.get("q") || "").trim().toLowerCase();
    if (query) records = records.filter((record) => `${record.title || ""} ${record.provider || ""}`.toLowerCase().includes(query));
    const status = (url.searchParams.get("status") || "").trim();
    if (status) records = records.filter((record) => record.status === status);
    const verificationStatus = (url.searchParams.get("verificationStatus") || "").trim();
    if (verificationStatus) records = records.filter((record) => record.verificationStatus === verificationStatus);
    return { status: 200, body: { items: records } };
  });

  route("GET", /^\/admin\/scholarships\/([^/]+)$/, async ({ auth, match }) => {
    requireAdmin(auth);
    const record = await findScholarship(store, decodeSegment(match[1]));
    if (!record) throw new HttpError(404, "Scholarship not found.");
    return { status: 200, body: { scholarship: record } };
  });

  function scholarshipPayload(body, existing = {}) {
    const title = typeof body.title === "string" ? body.title.trim() : "";
    const provider = typeof body.provider === "string" ? body.provider.trim() : "";
    if (!title || !provider || title.length > 250 || provider.length > 250) {
      throw new HttpError(400, "Title and provider are required.");
    }
    for (const key of ["sourceUrl", "applicationUrl"]) {
      if (body[key] && (typeof body[key] !== "string" || !/^https?:\/\//i.test(body[key]) || !URL.canParse(body[key]))) {
        throw new HttpError(400, `${key} must be a valid HTTP or HTTPS URL.`);
      }
    }
    const allowedStatuses = new Set(["draft", "needs_review", "published", "closed", "archived"]);
    const status = body.status || existing.status || "draft";
    if (!allowedStatuses.has(status)) throw new HttpError(400, "Scholarship status is invalid.");
    const verificationStatus = body.verificationStatus || existing.verificationStatus || "unknown";
    if (!["unknown", "verified", "needs_review", "outdated"].includes(verificationStatus)) {
      throw new HttpError(400, "Verification status is invalid.");
    }
    const sourceUrl = body.sourceUrl || body.source?.url || existing.sourceUrl || existing.source?.url || "";
    if (sourceUrl && (typeof sourceUrl !== "string" || !/^https?:\/\//i.test(sourceUrl) || !URL.canParse(sourceUrl))) {
      throw new HttpError(400, "sourceUrl must be a valid HTTP or HTTPS URL.");
    }
    if (status === "published" && (!sourceUrl || verificationStatus !== "verified")) {
      throw new HttpError(400, "Publishing requires a source URL and verified source review.");
    }
    const amount = body.benefit?.amount;
    if (body.benefit !== undefined && body.benefit !== null
      && (typeof body.benefit !== "object" || Array.isArray(body.benefit))) {
      throw new HttpError(400, "Benefit must be an object or null.");
    }
    if (amount !== undefined && amount !== null && (!Number.isFinite(Number(amount)) || Number(amount) < 0)) {
      throw new HttpError(400, "Benefit amount must be a non-negative number.");
    }
    if (body.maxFamilyIncome !== undefined && body.maxFamilyIncome !== null && body.maxFamilyIncome !== ""
      && (!Number.isFinite(Number(body.maxFamilyIncome)) || Number(body.maxFamilyIncome) < 0)) {
      throw new HttpError(400, "Maximum family income must be a non-negative number.");
    }

    const educationLevels = Array.isArray(body.educationLevels) ? body.educationLevels : existing.educationLevels || [];
    const courses = Array.isArray(body.courses) ? body.courses : existing.courses || [];
    const states = Array.isArray(body.states) ? body.states : existing.states || [];
    const criteria = {
      ...(existing.criteria || existing.eligibilityCriteria || existing.eligibility_criteria || {}),
      ...(body.criteria && typeof body.criteria === "object" && !Array.isArray(body.criteria) ? body.criteria : {}),
    };
    const syncCriteria = (field, aliases, key, value) => {
      if (!Object.hasOwn(body, field)) return;
      aliases.forEach((alias) => delete criteria[alias]);
      if (value !== null && value !== undefined) criteria[key] = value;
    };
    syncCriteria("educationLevels", ["educationLevel", "educationLevels", "education_levels"], "educationLevels", educationLevels);
    syncCriteria("courses", ["course", "courses"], "courses", courses);
    syncCriteria("states", ["domicileState", "states", "state"], "states", states);
    const maxFamilyIncome = body.maxFamilyIncome === undefined
      ? existing.maxFamilyIncome
      : body.maxFamilyIncome === null || body.maxFamilyIncome === ""
        ? null
        : Number(body.maxFamilyIncome);
    syncCriteria("maxFamilyIncome", ["maxFamilyIncome", "annualFamilyIncomeMax", "incomeMax"], "maxFamilyIncome", maxFamilyIncome);

    const now = new Date().toISOString();
    const record = {
      ...existing,
      ...body,
      id: existing.id || randomUUID(),
      title,
      provider,
      status,
      verificationStatus,
      educationLevels,
      courses,
      states,
      criteria,
      ...(body.maxFamilyIncome !== undefined || existing.maxFamilyIncome !== undefined ? { maxFamilyIncome } : {}),
      benefit: body.benefit === undefined ? existing.benefit || null : body.benefit,
      dates: body.dates === undefined
        ? { ...(existing.dates || {}), deadline: body.deadline || existing.dates?.deadline || existing.deadline || null }
        : body.dates,
      source: body.source || existing.source || (body.sourceUrl ? { url: body.sourceUrl } : null),
      createdAt: existing.createdAt || now,
      updatedAt: now,
      lastVerifiedAt: verificationStatus === "verified" && existing.verificationStatus !== "verified"
        ? now
        : existing.lastVerifiedAt || body.lastVerifiedAt || null,
    };
    if (body.deadline !== undefined) record.deadline = body.deadline || null;
    if (body.sourceUrl !== undefined) record.source = body.sourceUrl ? { ...(record.source || {}), url: body.sourceUrl } : null;
    if (body.applicationUrl !== undefined) record.applicationUrl = body.applicationUrl || null;
    return record;
  }

  route("POST", /^\/admin\/scholarships$/, async ({ auth, body }) => {
    const session = requireAdmin(auth);
    const record = scholarshipPayload(body);
    const audit = makeAuditEntry(session.user, "scholarship.created", record.id, `Created "${record.title}".`);
    await store.runTransaction(async (transaction) => {
      await transaction.create("scholarships", record.id, record);
      await transaction.create("audit_log", audit.id, audit);
    });
    return { status: 201, body: { scholarship: record } };
  });

  route("PUT", /^\/admin\/scholarships\/([^/]+)$/, async ({ auth, body, match }) => {
    const session = requireAdmin(auth);
    const id = decodeSegment(match[1]);
    const existing = await findScholarship(store, id);
    if (!existing) throw new HttpError(404, "Scholarship not found.");
    const record = scholarshipPayload(body, existing);
    record.id = id;
    const audit = makeAuditEntry(session.user, "scholarship.updated", id, `Updated "${record.title}".`);
    await store.runTransaction(async (transaction) => {
      await transaction.set("scholarships", id, record);
      await transaction.create("audit_log", audit.id, audit);
    });
    return { status: 200, body: { scholarship: record } };
  });

  route("GET", /^\/admin\/discovered$/, async ({ auth }) => {
    requireAdmin(auth);
    const records = (await store.list("discoveries"))
      .filter((item) => item.state === "pending_review")
      .sort((a, b) => String(b.discoveredAt || "").localeCompare(String(a.discoveredAt || "")));
    return { status: 200, body: { items: records } };
  });

  route("POST", /^\/admin\/discovered\/([^/]+)\/(approve|reject|duplicate)$/, async ({ auth, match }) => {
    const session = requireAdmin(auth);
    const id = decodeSegment(match[1]);
    const action = match[2];
    const discovery = await store.get("discoveries", id);
    if (!discovery) throw new HttpError(404, "Discovery not found.");
    if (discovery.state !== "pending_review") {
      throw new HttpError(409, "This discovery has already been reviewed.");
    }
    const state = action === "approve" ? "approved_to_draft" : action === "duplicate" ? "duplicate" : "rejected";
    const updatedAt = new Date().toISOString();
    let record;
    if (action === "approve") {
      const sourceUrl = discovery.sourceUrl || discovery.url || discovery.source?.url || "";
      const safeSourceUrl = typeof sourceUrl === "string"
        && /^https?:\/\//i.test(sourceUrl)
        && URL.canParse(sourceUrl)
        ? sourceUrl
        : "";
      record = scholarshipPayload({
        ...discovery,
        title: discovery.title,
        provider: discovery.provider || discovery.sourceName || "Provider not specified",
        sourceUrl: safeSourceUrl,
        verificationStatus: discovery.verificationStatus || "unknown",
        status: "draft",
      });
    }
    const audit = makeAuditEntry(session.user, `discovery.${action}`, id, `Marked discovery ${state}.`);
    await store.runTransaction(async (transaction) => {
      await transaction.update("discoveries", id, {
        state,
        updatedAt,
        reviewedAt: updatedAt,
        reviewedBy: session.user.id,
      });
      if (record) await transaction.create("scholarships", record.id, record);
      await transaction.create("audit_log", audit.id, audit);
    });
    return {
      status: 200,
      body: {
        ok: true,
        state,
        scholarshipId: record?.id || null,
      },
    };
  });

  route("GET", /^\/admin\/sources$/, async ({ auth }) => {
    requireAdmin(auth);
    return { status: 200, body: { items: await store.list("sources") } };
  });

  route("PUT", /^\/admin\/sources\/([^/]+)$/, async ({ auth, body, match }) => {
    const session = requireAdmin(auth);
    const id = decodeSegment(match[1]);
    const existing = await store.get("sources", id);
    if (!existing) throw new HttpError(404, "Source not found.");
    if (typeof body.enabled !== "boolean") throw new HttpError(400, "enabled must be a boolean.");
    const source = { ...existing, ...body, id, updatedAt: new Date().toISOString() };
    const audit = makeAuditEntry(session.user, "source.updated", id, `${source.enabled ? "Enabled" : "Disabled"} source "${source.name || id}".`);
    await store.runTransaction(async (transaction) => {
      await transaction.set("sources", id, source);
      await transaction.create("audit_log", audit.id, audit);
    });
    return { status: 200, body: { source } };
  });

  route("GET", /^\/admin\/audit$/, async ({ auth }) => {
    requireAdmin(auth);
    const items = await store.list("audit_log");
    items.sort((a, b) => String(b.timestamp || "").localeCompare(String(a.timestamp || "")));
    return { status: 200, body: { items: items.slice(0, 200) } };
  });

  const server = createHttpServer(async (request, response) => {
    const origin = request.headers.origin;
    if (origin && allowedOrigins.has(origin)) {
      response.setHeader("Access-Control-Allow-Origin", origin);
      response.setHeader("Access-Control-Allow-Credentials", "true");
      response.setHeader("Vary", "Origin");
    }
    response.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
    response.setHeader("Access-Control-Allow-Headers", "Authorization,Content-Type");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("X-Frame-Options", "DENY");
    response.setHeader("Referrer-Policy", "no-referrer");

    if (request.method === "OPTIONS") {
      response.writeHead(204);
      response.end();
      return;
    }

    try {
      const url = new URL(request.url, "http://localhost");
      const path = url.pathname.replace(/^\/api(?=\/|$)/, "") || "/";
      const matchedRoute = routes.find((entry) => entry.method === request.method && entry.pattern.test(path));
      if (!matchedRoute) throw new HttpError(404, "API route not found.");
      const match = path.match(matchedRoute.pattern);
      const body = ["POST", "PUT", "PATCH", "DELETE"].includes(request.method) ? await readJson(request) : {};
      const auth = await authFor(request);
      const result = await matchedRoute.handler({ request, response, url, body, match, auth });
      jsonResponse(response, result.status || 200, result.body ?? {}, result.headers || {});
    } catch (error) {
      if (error instanceof HttpError) {
        jsonResponse(response, error.status, { message: error.message });
      } else {
        console.error("API request failed:", error);
        jsonResponse(response, 500, { message: "The service could not complete the request." });
      }
    }
  });

  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const store = createFirestoreStore();
  const app = createApp({ store });
  const port = Number(process.env.PORT || 5000);
  app.listen(port, "0.0.0.0", () => {
    console.log(`FundPath Firestore API listening on port ${port}`);
  });
}
