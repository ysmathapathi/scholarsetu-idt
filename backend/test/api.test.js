import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { hashPassword, hashToken } from "../src/credentials.js";
import { createApp } from "../src/server.js";

class MemoryStore {
  collections = new Map();

  collection(name) {
    if (!this.collections.has(name)) this.collections.set(name, new Map());
    return this.collections.get(name);
  }

  async get(collection, id) {
    const data = this.collection(collection).get(id);
    return data ? { id, ...data } : null;
  }

  async create(collection, id, data) {
    const documents = this.collection(collection);
    if (documents.has(id)) {
      const error = new Error("Document already exists");
      error.code = 6;
      throw error;
    }
    documents.set(id, structuredClone(data));
    return { id, ...data };
  }

  async set(collection, id, data) {
    this.collection(collection).set(id, structuredClone(data));
    return { id, ...data };
  }

  async update(collection, id, data) {
    const documents = this.collection(collection);
    if (!documents.has(id)) throw new Error("Document not found");
    documents.set(id, { ...documents.get(id), ...structuredClone(data) });
    return this.get(collection, id);
  }

  async delete(collection, id) {
    this.collection(collection).delete(id);
  }

  async list(collection) {
    return [...this.collection(collection)].map(([id, data]) => ({ id, ...structuredClone(data) }));
  }

  async query(collection, field, operator, value) {
    assert.equal(operator, "==");
    return (await this.list(collection)).filter((item) => item[field] === value);
  }

  async runTransaction(work) {
    return work({
      get: (collection, id) => this.get(collection, id),
      create: (collection, id, data) => this.create(collection, id, data),
      set: (collection, id, data) => this.set(collection, id, data),
      update: (collection, id, data) => this.update(collection, id, data),
      delete: (collection, id) => this.delete(collection, id),
    });
  }
}

const store = new MemoryStore();
const server = createApp({ store, environment: { FRONTEND_ORIGINS: "http://localhost:3000" } });
let baseUrl;

before(async () => {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api`;
});

after(async () => {
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});

async function call(path, { method = "GET", token, body } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() };
}

test("auth, profile matching, private student data, and admin publishing", async () => {
  assert.deepEqual((await call("/health")).body, { status: "ok", database: "firestore" });
  assert.equal((await call("/dashboard")).status, 401);

  const registration = await call("/auth/register", {
    method: "POST",
    body: {
      name: "Asha Student",
      email: "asha@example.com",
      password: "studentPass123",
      role: "admin",
    },
  });
  assert.equal(registration.status, 201);
  assert.equal(registration.body.user.role, "student");
  const studentToken = registration.body.token;
  assert.equal((await call("/auth/me", { token: studentToken })).body.user.email, "asha@example.com");
  assert.equal((await call("/auth/register", {
    method: "POST",
    body: { name: "Duplicate", email: "ASHA@example.com", password: "studentPass123" },
  })).status, 409);

  const profile = await call("/users/profile", {
    method: "PUT",
    token: studentToken,
    body: {
      domicileState: "Karnataka",
      educationLevel: "Undergraduate",
      course: "Engineering",
      studyYear: "2",
    },
  });
  assert.equal(profile.body.profile.profileComplete, true);

  const adminId = hashToken("admin@example.com");
  await store.create("users", adminId, {
    email: "admin@example.com",
    name: "Admin",
    passwordHash: await hashPassword("adminPass123"),
    role: "admin",
    createdAt: new Date().toISOString(),
  });
  await store.set("profiles", adminId, {});
  const adminLogin = await call("/auth/login", {
    method: "POST",
    body: { email: "admin@example.com", password: "adminPass123" },
  });
  assert.equal(adminLogin.status, 200);
  const adminToken = adminLogin.body.token;

  const denied = await call("/admin/scholarships", {
    method: "POST",
    token: studentToken,
    body: { title: "Not permitted", provider: "Provider", status: "published" },
  });
  assert.equal(denied.status, 403);

  const unverifiedPublish = await call("/admin/scholarships", {
    method: "POST",
    token: adminToken,
    body: { title: "Not ready", provider: "Example Foundation", status: "published" },
  });
  assert.equal(unverifiedPublish.status, 400);

  const created = await call("/admin/scholarships", {
    method: "POST",
    token: adminToken,
    body: {
      title: "Engineering Support Award",
      provider: "Example Foundation",
      summary: "Support for engineering students.",
      sourceUrl: "https://example.org/scholarships/engineering-award",
      status: "published",
      verificationStatus: "verified",
      educationLevels: ["Undergraduate"],
      courses: ["Engineering"],
      states: ["Karnataka"],
      criteria: {
        educationLevels: ["Undergraduate"],
        courses: ["Engineering"],
        states: ["Karnataka"],
      },
    },
  });
  assert.equal(created.status, 201);
  const scholarshipId = created.body.scholarship.id;
  assert.equal((await call("/scholarships")).body.items.length, 1);
  const matches = await call("/eligibility/results", { token: studentToken });
  assert.equal(matches.body.items[0].status, "eligible");

  assert.equal((await call("/saved", { token: studentToken })).body.items.length, 0);
  assert.equal((await call("/saved", {
    method: "POST",
    token: studentToken,
    body: { scholarshipId },
  })).status, 201);
  assert.equal((await call("/saved", { token: studentToken })).body.items[0].id, scholarshipId);

  const application = await call("/applications", {
    method: "POST",
    token: studentToken,
    body: { scholarshipId, status: "interested" },
  });
  assert.equal(application.status, 201);
  assert.equal((await call(`/applications/${application.body.id}`, {
    method: "PUT",
    token: studentToken,
    body: { status: "applied" },
  })).status, 200);

  const secondStudent = await call("/auth/register", {
    method: "POST",
    body: { name: "Ravi Student", email: "ravi@example.com", password: "raviPass123" },
  });
  assert.equal((await call(`/applications/${application.body.id}`, {
    method: "PUT",
    token: secondStudent.body.token,
    body: { status: "awarded" },
  })).status, 404);
  assert.equal((await call("/saved", { token: secondStudent.body.token })).body.items.length, 0);

  const audit = await call("/admin/audit", { token: adminToken });
  assert.equal(audit.body.items[0].action, "scholarship.created");
  assert.equal((await call("/admin/audit", { token: studentToken })).status, 403);

  const discoveryId = hashToken("pending-review-discovery");
  await store.create("discoveries", discoveryId, {
    title: "Pending Review Award",
    provider: "Review Foundation",
    sourceUrl: "https://example.org/review-award",
    state: "pending_review",
    verificationStatus: "unknown",
    discoveredAt: new Date().toISOString(),
  });
  const pending = await call("/admin/discovered", { token: adminToken });
  assert.equal(pending.body.items.some((item) => item.id === discoveryId), true);

  const approved = await call(`/admin/discovered/${discoveryId}/approve`, {
    method: "POST",
    token: adminToken,
    body: {},
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.ok, true);
  assert.equal(typeof approved.body.scholarshipId, "string");
  assert.equal((await call(`/admin/scholarships/${approved.body.scholarshipId}`, { token: adminToken })).body.scholarship.status, "draft");

  const repeated = await call(`/admin/discovered/${discoveryId}/approve`, {
    method: "POST",
    token: adminToken,
    body: {},
  });
  assert.equal(repeated.status, 409);

  const needsReviewFilter = await call("/admin/scholarships?status=needs_review", { token: adminToken });
  assert.equal(needsReviewFilter.status, 200);
  assert.equal(needsReviewFilter.body.items.every((item) => item.status === "needs_review"), true);

  await call("/auth/logout", { method: "POST", token: studentToken, body: {} });
  assert.equal((await call("/auth/me", { token: studentToken })).status, 401);
});

test("example: API login grants access only with a valid token", async () => {
  const credentials = {
    name: "Example Auth User",
    email: "example-auth@example.com",
    password: "examplePass123",
  };
  const registration = await call("/auth/register", {
    method: "POST",
    body: credentials,
  });
  assert.equal(registration.status, 201);

  assert.equal((await call("/users/profile")).status, 401);
  assert.equal((await call("/users/profile", { token: "invalid-token" })).status, 401);

  const login = await call("/auth/login", {
    method: "POST",
    body: { email: credentials.email, password: credentials.password },
  });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.email, credentials.email);
  assert.equal((await call("/users/profile", { token: login.body.token })).status, 200);
});

test("profile and eligibility fixes, application status, reset, and login limiting", async () => {
  const registration = await call("/auth/register", {
    method: "POST",
    body: { name: "Test Student", email: "test-fixes@example.com", password: "testFix123" },
  });
  assert.equal(registration.status, 201);
  const token = registration.body.token;

  assert.equal((await call("/users/profile", {
    method: "PUT",
    token,
    body: { annualFamilyIncome: "abc" },
  })).status, 400);

  const formattedProfile = await call("/users/profile", {
    method: "PUT",
    token,
    body: {
      domicileState: "Karnataka",
      educationLevel: "Undergraduate",
      course: "BTech",
      studyYear: "2",
      annualFamilyIncome: "3,00,000",
    },
  });
  assert.equal(formattedProfile.status, 200);
  assert.equal(formattedProfile.body.profile.annualFamilyIncome, "300000");

  const adminId = hashToken("fixes-admin@example.com");
  await store.create("users", adminId, {
    email: "fixes-admin@example.com",
    name: "Fixes Admin",
    passwordHash: await hashPassword("fixesAdmin123"),
    role: "admin",
    createdAt: new Date().toISOString(),
  });
  await store.set("profiles", adminId, {});
  const adminLogin = await call("/auth/login", {
    method: "POST",
    body: { email: "fixes-admin@example.com", password: "fixesAdmin123" },
  });
  const adminToken = adminLogin.body.token;

  const scholarship = await call("/admin/scholarships", {
    method: "POST",
    token: adminToken,
    body: {
      title: "Fix Verification Award",
      provider: "Fix Foundation",
      status: "published",
      verificationStatus: "verified",
      sourceUrl: "https://example.org/fix-award",
      educationLevels: ["Undergraduate"],
      states: ["Karnataka"],
      courses: ["B.Tech"],
      criteria: {},
    },
  });
  assert.equal(scholarship.status, 201);
  const result = await call("/eligibility/check", {
    method: "POST",
    token,
    body: { scholarshipId: scholarship.body.scholarship.id },
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.result.status, "eligible");

  const application = await call("/applications", {
    method: "POST",
    token,
    body: { scholarshipId: scholarship.body.scholarship.id, status: "applied" },
  });
  assert.equal(application.status, 201);
  const repeated = await call("/applications", {
    method: "POST",
    token,
    body: { scholarshipId: scholarship.body.scholarship.id },
  });
  assert.equal(repeated.status, 201);
  assert.equal(repeated.body.status, "applied");

  assert.equal((await call("/auth/forgot-password", {
    method: "POST",
    body: { email: "test-fixes@example.com" },
  })).status, 202);

  let blocked;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    blocked = await call("/auth/login", {
      method: "POST",
      body: { email: "test-fixes@example.com", password: "wrongPassword123" },
    });
  }
  assert.equal(blocked.status, 429);
  const blockedAgain = await call("/auth/login", {
    method: "POST",
    body: { email: "test-fixes@example.com", password: "wrongPassword123" },
  });
  assert.equal(blockedAgain.status, 429);
});
