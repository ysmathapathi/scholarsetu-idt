import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import ExcelJS from "exceljs";
import { hashToken } from "../src/credentials.js";
import { createFirestoreStore } from "../src/firestore.js";

const apiBaseUrl = (process.env.API_BASE_URL || "http://127.0.0.1:5000/api").replace(/\/$/, "");
const logPath = resolve(process.env.API_TEST_LOG || "test-results/api-endpoints.log");
const workbookPath = resolve(process.env.API_TEST_XLSX || "test-results/api-endpoints.xlsx");
const runId = randomUUID();
const startedAt = new Date().toISOString();
const password = `ApiTest-${randomUUID()}8a`;
const studentEmail = `api-student-${runId}@example.invalid`;
const adminEmail = `api-admin-${runId}@example.invalid`;
const results = [];
const cleanups = [];
const store = createFirestoreStore();
const userIds = [];
const discoveryIds = [];
const notificationIds = [];
const sourceId = randomUUID();
const approvedTitle = `API endpoint test approved ${runId}`;
let studentToken;
let adminToken;
let scholarshipId;

function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [
    key,
    /password|token|secret|credential/i.test(key) ? "[REDACTED]" : redact(child),
  ]));
}

async function request(method, path, { token, body, origin } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (origin) headers.Origin = origin;
  if (body !== undefined) headers["Content-Type"] = "application/json";

  const response = await fetch(`${apiBaseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let responseBody = null;
  if (text) {
    try {
      responseBody = JSON.parse(text);
    } catch {
      responseBody = text;
    }
  }
  return {
    status: response.status,
    body: responseBody,
    allowOrigin: response.headers.get("access-control-allow-origin"),
  };
}

async function testEndpoint(label, method, path, expectedStatus, options = {}, validate) {
  const entry = {
    label,
    method,
    path,
    expectedStatus,
    request: redact(options.body === undefined ? null : options.body),
  };
  try {
    const response = await request(method, path, options);
    entry.actualStatus = response.status;
    entry.response = response.body;
    entry.pass = response.status === expectedStatus && (!validate || validate(response.body, response));
    entry.rawResponse = response.body;
    entry.allowOrigin = response.allowOrigin;
    if (!entry.pass && response.status === expectedStatus && validate) {
      entry.validation = "Response body did not satisfy the endpoint assertion.";
    }
  } catch (error) {
    entry.actualStatus = "ERROR";
    entry.response = { message: error.message };
    entry.pass = false;
  }
  results.push(entry);
  return entry;
}

async function requirePass(entry) {
  if (!entry.pass) throw new Error(`${entry.label} failed; see ${logPath}`);
}

async function testAndRequire(label, method, path, expectedStatus, options, validate) {
  const entry = await testEndpoint(label, method, path, expectedStatus, options, validate);
  await requirePass(entry);
  return entry;
}

async function cleanupDocument(collection, id) {
  await store.delete(collection, id);
}

async function cleanupTestData() {
  const ownedUsers = new Set(userIds);
  const collections = [
    "sessions",
    "saved_scholarships",
    "applications",
    "notifications",
    "profiles",
    "users",
  ];
  for (const collection of collections) {
    try {
      const docs = await store.list(collection);
      for (const doc of docs) {
        if (ownedUsers.has(doc.userId)
          || ((collection === "users" || collection === "profiles") && ownedUsers.has(doc.id))) {
          await cleanupDocument(collection, doc.id);
        }
      }
      cleanups.push({ collection, status: "cleaned" });
    } catch (error) {
      cleanups.push({ collection, status: "failed", message: error.message });
    }
  }

  const fixedDocuments = [
    ...discoveryIds.map((id) => ["discoveries", id]),
    ["sources", sourceId],
  ];
  if (scholarshipId) fixedDocuments.push(["scholarships", scholarshipId]);
  for (const [collection, id] of fixedDocuments) {
    try {
      await cleanupDocument(collection, id);
      cleanups.push({ collection, id, status: "cleaned" });
    } catch (error) {
      cleanups.push({ collection, id, status: "failed", message: error.message });
    }
  }

  try {
    const scholarships = await store.list("scholarships");
    for (const record of scholarships) {
      if (record.title === approvedTitle) {
        await cleanupDocument("scholarships", record.id);
      }
    }
    cleanups.push({ collection: "approved-test-scholarships", status: "cleaned" });
  } catch (error) {
    cleanups.push({ collection: "approved-test-scholarships", status: "failed", message: error.message });
  }

  try {
    const auditRows = await store.list("audit_log");
    const testAdminId = userIds[1];
    for (const row of auditRows) {
      if (testAdminId && row.adminId === testAdminId) {
        await cleanupDocument("audit_log", row.id);
      }
    }
    cleanups.push({ collection: "test-audit-records", status: "cleaned" });
  } catch (error) {
    cleanups.push({ collection: "test-audit-records", status: "failed", message: error.message });
  }

  try {
    const messages = await store.list("contact_messages");
    for (const message of messages) {
      if (message.email === studentEmail && String(message.message).includes(runId)) {
        await cleanupDocument("contact_messages", message.id);
      }
    }
    cleanups.push({ collection: "test-contact-messages", status: "cleaned" });
  } catch (error) {
    cleanups.push({ collection: "test-contact-messages", status: "failed", message: error.message });
  }

  for (const id of notificationIds) {
    try {
      await cleanupDocument("notifications", id);
    } catch (error) {
      cleanups.push({ collection: "notifications", id, status: "failed", message: error.message });
    }
  }
}

async function run() {
  await testAndRequire(
    "Health",
    "GET",
    "/health",
    200,
    {},
    (body) => body?.status === "ok" && body?.database === "firestore",
  );
  await testAndRequire(
    "CORS preflight",
    "OPTIONS",
    "/health",
    204,
    { origin: "http://localhost:3000" },
  );
  await testAndRequire(
    "Firebase Hosting CORS preflight",
    "OPTIONS",
    "/auth/google",
    204,
    { origin: "https://fundpath-app.web.app" },
    (_body, response) => response.allowOrigin === "https://fundpath-app.web.app",
  );
  await testAndRequire(
    "Google sign-in rejects missing token",
    "POST",
    "/auth/google",
    400,
    { body: {} },
  );
  await testAndRequire(
    "Google sign-in rejects invalid token",
    "POST",
    "/auth/google",
    401,
    { body: { idToken: "invalid-endpoint-test-token" } },
  );

  const studentId = hashToken(studentEmail);
  userIds.push(studentId);
  const registration = await testAndRequire(
    "Register student",
    "POST",
    "/auth/register",
    201,
    { body: { name: "API Endpoint Test Student", email: studentEmail, password } },
    (body) => body?.user?.role === "student" && typeof body?.token === "string",
  );
  studentToken = registration.rawResponse.token;

  await testAndRequire(
    "Reject duplicate registration",
    "POST",
    "/auth/register",
    409,
    { body: { name: "Duplicate Test User", email: studentEmail, password } },
  );

  await testAndRequire(
    "Login student",
    "POST",
    "/auth/login",
    200,
    { body: { email: studentEmail, password } },
    (body) => body?.user?.role === "student" && typeof body?.token === "string",
  ).then((entry) => { studentToken = entry.rawResponse.token; });

  await testAndRequire(
    "Get current user",
    "GET",
    "/auth/me",
    200,
    { token: studentToken },
    (body) => body?.user?.email === studentEmail,
  );
  await testEndpoint(
    "Forgot password (email integration unavailable)",
    "POST",
    "/auth/forgot-password",
    503,
    { body: { email: studentEmail } },
  ).then(requirePass);

  const adminId = hashToken(adminEmail);
  userIds.push(adminId);
  const adminRegistration = await testAndRequire(
    "Register admin test account",
    "POST",
    "/auth/register",
    201,
    { body: { name: "API Endpoint Test Admin", email: adminEmail, password } },
    (body) => body?.user?.role === "student",
  );
  await store.update("users", adminId, { role: "admin" });
  const adminLogin = await testAndRequire(
    "Login admin",
    "POST",
    "/auth/login",
    200,
    { body: { email: adminEmail, password } },
    (body) => body?.user?.role === "admin" && typeof body?.token === "string",
  );
  adminToken = adminLogin.rawResponse.token;
  await cleanupDocument("sessions", hashToken(adminRegistration.rawResponse.token));

  await testAndRequire("Admin route rejects anonymous request", "GET", "/admin/overview", 401);
  await testAndRequire(
    "Admin route rejects student role",
    "GET",
    "/admin/overview",
    403,
    { token: studentToken },
  );

  const created = await testAndRequire(
    "Create published scholarship",
    "POST",
    "/admin/scholarships",
    201,
    {
      token: adminToken,
      body: {
        title: `API endpoint test scholarship ${runId}`,
        provider: "Endpoint Test Provider",
        summary: "Temporary API endpoint verification record.",
        sourceUrl: "https://example.org/api-endpoint-test",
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
    },
    (body) => typeof body?.scholarship?.id === "string",
  );
  scholarshipId = created.rawResponse.scholarship.id;

  const updatedScholarship = await testAndRequire(
    "Update scholarship",
    "PUT",
    `/admin/scholarships/${encodeURIComponent(scholarshipId)}`,
    200,
    {
      token: adminToken,
      body: {
        ...created.rawResponse.scholarship,
        summary: `Updated temporary record ${runId}`,
      },
    },
    (body) => body?.scholarship?.summary === `Updated temporary record ${runId}`,
  );

  await testAndRequire(
    "List public scholarships",
    "GET",
    "/scholarships?limit=1",
    200,
    {},
    (body) => Array.isArray(body?.items) && typeof body?.total === "number",
  );
  await testAndRequire(
    "Get public scholarship",
    "GET",
    `/scholarships/${encodeURIComponent(scholarshipId)}`,
    200,
    {},
    (body) => body?.scholarship?.id === scholarshipId,
  );
  await testAndRequire(
    "Get profile",
    "GET",
    "/users/profile",
    200,
    { token: studentToken },
    (body) => body?.profile?.email === studentEmail,
  );
  await testAndRequire(
    "Update profile",
    "PUT",
    "/users/profile",
    200,
    {
      token: studentToken,
      body: {
        fullName: "API Endpoint Test Student",
        domicileState: "Karnataka",
        educationLevel: "Undergraduate",
        course: "Engineering",
        studyYear: "2",
      },
    },
    (body) => body?.profile?.profileComplete === true,
  );
  await testAndRequire(
    "Get eligibility results",
    "GET",
    "/eligibility/results",
    200,
    { token: studentToken },
    (body) => Array.isArray(body?.items) && body.items.some((item) => item.scholarshipId === scholarshipId),
  );
  await testAndRequire(
    "Check scholarship eligibility",
    "POST",
    "/eligibility/check",
    200,
    { token: studentToken, body: { scholarshipId } },
    (body) => body?.result?.status === "eligible",
  );

  await testAndRequire(
    "List saved scholarships",
    "GET",
    "/saved",
    200,
    { token: studentToken },
    (body) => Array.isArray(body?.items),
  );
  await testAndRequire(
    "Save scholarship",
    "POST",
    "/saved",
    201,
    { token: studentToken, body: { scholarshipId } },
    (body) => body?.ok === true,
  );
  await testAndRequire(
    "List saved scholarships after create",
    "GET",
    "/saved",
    200,
    { token: studentToken },
    (body) => body?.items?.some((item) => item.id === scholarshipId),
  );
  await testAndRequire(
    "Delete saved scholarship",
    "DELETE",
    `/saved/${encodeURIComponent(scholarshipId)}`,
    200,
    { token: studentToken },
    (body) => body?.ok === true,
  );

  await testAndRequire(
    "List applications",
    "GET",
    "/applications",
    200,
    { token: studentToken },
    (body) => Array.isArray(body?.items),
  );
  const application = await testAndRequire(
    "Create application tracker entry",
    "POST",
    "/applications",
    201,
    { token: studentToken, body: { scholarshipId, status: "interested" } },
    (body) => typeof body?.id === "string",
  );
  await testAndRequire(
    "Update application tracker entry",
    "PUT",
    `/applications/${encodeURIComponent(application.rawResponse.id)}`,
    200,
    { token: studentToken, body: { status: "applied" } },
    (body) => body?.ok === true,
  );

  const notificationIdsForRun = [randomUUID(), randomUUID()];
  notificationIds.push(...notificationIdsForRun);
  for (const [index, id] of notificationIdsForRun.entries()) {
    await store.set("notifications", id, {
      userId: studentId,
      title: `Endpoint test notification ${index + 1}`,
      message: runId,
      read: false,
      createdAt: new Date().toISOString(),
    });
  }
  await testAndRequire(
    "List notifications",
    "GET",
    "/notifications",
    200,
    { token: studentToken },
    (body) => body?.items?.length === 2,
  );
  await testAndRequire(
    "Mark notification read",
    "PUT",
    `/notifications/${encodeURIComponent(notificationIdsForRun[0])}/read`,
    200,
    { token: studentToken, body: {} },
    (body) => body?.ok === true,
  );
  await testAndRequire(
    "Mark all notifications read",
    "PUT",
    "/notifications/read-all",
    200,
    { token: studentToken, body: {} },
    (body) => body?.ok === true,
  );
  await testAndRequire(
    "Get student dashboard",
    "GET",
    "/dashboard",
    200,
    { token: studentToken },
    (body) => typeof body?.summary?.saved === "number" && Array.isArray(body?.recommendedMatches),
  );
  await testAndRequire(
    "Submit contact message",
    "POST",
    "/contact",
    202,
    {
      body: {
        name: "API Endpoint Test",
        email: studentEmail,
        message: `Temporary endpoint test message ${runId}`,
      },
    },
    (body) => body?.ok === true,
  );

  await testAndRequire(
    "Get admin overview",
    "GET",
    "/admin/overview",
    200,
    { token: adminToken },
    (body) => typeof body?.counts?.activeScholarships === "number",
  );
  await testAndRequire(
    "List admin scholarships",
    "GET",
    "/admin/scholarships?q=API%20endpoint%20test",
    200,
    { token: adminToken },
    (body) => Array.isArray(body?.items),
  );
  await testAndRequire(
    "Get admin scholarship",
    "GET",
    `/admin/scholarships/${encodeURIComponent(scholarshipId)}`,
    200,
    { token: adminToken },
    (body) => body?.scholarship?.id === scholarshipId,
  );

  for (const action of ["approve", "reject", "duplicate"]) {
    const id = randomUUID();
    discoveryIds.push(id);
    await store.create("discoveries", id, {
      title: action === "approve" ? approvedTitle : `API endpoint test ${action} ${runId}`,
      provider: "Endpoint Test Provider",
      sourceName: "Endpoint Test Source",
      url: "https://example.org/discovery-test",
      state: "pending_review",
      discoveredAt: new Date().toISOString(),
    });
  }
  await testAndRequire(
    "List discovered scholarships",
    "GET",
    "/admin/discovered",
    200,
    { token: adminToken },
    (body) => Array.isArray(body?.items) && body.items.length >= 3,
  );
  for (let index = 0; index < ["approve", "reject", "duplicate"].length; index += 1) {
    const action = ["approve", "reject", "duplicate"][index];
    await testAndRequire(
      `Review discovery (${action})`,
      "POST",
      `/admin/discovered/${encodeURIComponent(discoveryIds[index])}/${action}`,
      200,
      { token: adminToken, body: {} },
      (body) => body?.ok === true,
    );
  }

  await store.set("sources", sourceId, {
    name: `API endpoint test source ${runId}`,
    type: "test",
    baseUrl: "https://example.org",
    enabled: true,
    createdAt: new Date().toISOString(),
  });
  await testAndRequire(
    "List admin sources",
    "GET",
    "/admin/sources",
    200,
    { token: adminToken },
    (body) => body?.items?.some((item) => item.id === sourceId),
  );
  await testAndRequire(
    "Update source",
    "PUT",
    `/admin/sources/${encodeURIComponent(sourceId)}`,
    200,
    { token: adminToken, body: { id: sourceId, enabled: false } },
    (body) => body?.source?.enabled === false,
  );
  await testAndRequire(
    "Get admin audit log",
    "GET",
    "/admin/audit",
    200,
    { token: adminToken },
    (body) => Array.isArray(body?.items) && body.items.some((item) => item.record === scholarshipId),
  );

  await testAndRequire(
    "Logout student",
    "POST",
    "/auth/logout",
    200,
    { token: studentToken, body: {} },
    (body) => body?.ok === true,
  );
  await testAndRequire(
    "Reject logged-out session",
    "GET",
    "/auth/me",
    401,
    { token: studentToken },
  );
  await testAndRequire(
    "Logout admin",
    "POST",
    "/auth/logout",
    200,
    { token: adminToken, body: {} },
    (body) => body?.ok === true,
  );

  if (updatedScholarship.rawResponse.scholarship.id !== scholarshipId) {
    throw new Error("Scholarship update changed the record ID.");
  }
}

try {
  await run();
} catch (error) {
  results.push({ label: "Test runner", pass: false, error: error.message });
} finally {
  await cleanupTestData();
  await mkdir(dirname(logPath), { recursive: true });
  const passed = results.filter((result) => result.pass).length;
  const failed = results.length - passed;
  const report = [
    "FundPath API endpoint test log",
    `Run ID: ${runId}`,
    `API base URL: ${apiBaseUrl}`,
    `Started: ${startedAt}`,
    `Endpoint checks: ${passed} passed, ${failed} failed, ${results.length} total`,
    "",
    ...results.flatMap((result, index) => [
      `=== ${index + 1}. ${result.label} ===`,
      `Request: ${result.method || ""} ${result.path || ""}`.trim(),
      `Expected status: ${result.expectedStatus ?? "n/a"}`,
      `Actual status: ${result.actualStatus ?? "n/a"}`,
      `Result: ${result.pass ? "PASS" : "FAIL"}`,
      `Request body: ${JSON.stringify(result.request ?? null)}`,
      `Response: ${JSON.stringify(redact(result.response ?? result.error ?? null))}`,
      result.validation ? `Validation: ${result.validation}` : "",
      "",
    ]),
    "=== Cleanup ===",
    ...cleanups.map((item) => JSON.stringify(item)),
    `Completed: ${new Date().toISOString()}`,
    "",
  ].filter((line) => line !== undefined);
  await writeFile(logPath, report.join("\n"), "utf8");
  await mkdir(dirname(workbookPath), { recursive: true });
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "FundPath API endpoint test suite";
  workbook.created = new Date();
  const summary = workbook.addWorksheet("Summary");
  summary.columns = [
    { header: "Item", key: "item", width: 25 },
    { header: "Value", key: "value", width: 65 },
  ];
  summary.addRows([
    { item: "Run ID", value: runId },
    { item: "API base URL", value: apiBaseUrl },
    { item: "Started", value: startedAt },
    { item: "Completed", value: new Date().toISOString() },
    { item: "Endpoint checks", value: results.length },
    { item: "Passed", value: passed },
    { item: "Failed", value: failed },
    { item: "Cleanup failures", value: cleanups.filter((item) => item.status === "failed").length },
  ]);
  summary.getRow(1).font = { bold: true };
  const endpoints = workbook.addWorksheet("Endpoint Results");
  endpoints.columns = [
    { header: "#", key: "number", width: 7 },
    { header: "Endpoint check", key: "label", width: 37 },
    { header: "Method", key: "method", width: 12 },
    { header: "Path", key: "path", width: 46 },
    { header: "Expected status", key: "expected", width: 17 },
    { header: "Actual status", key: "actual", width: 15 },
    { header: "Result", key: "result", width: 12 },
    { header: "Request body (redacted)", key: "request", width: 55 },
    { header: "Response (redacted)", key: "response", width: 65 },
    { header: "CORS allow-origin", key: "allowOrigin", width: 34 },
    { header: "Notes", key: "notes", width: 45 },
  ];
  results.forEach((result, index) => {
    endpoints.addRow({
      number: index + 1,
      label: result.label,
      method: result.method,
      path: result.path,
      expected: result.expectedStatus,
      actual: result.actualStatus,
      result: result.pass ? "PASS" : "FAIL",
      request: JSON.stringify(redact(result.request ?? null)),
      response: JSON.stringify(redact(result.response ?? result.error ?? null)),
      allowOrigin: result.allowOrigin || "",
      notes: result.validation || result.error || "",
    });
  });
  endpoints.getRow(1).font = { bold: true };
  endpoints.views = [{ state: "frozen", ySplit: 1 }];
  endpoints.autoFilter = "A1:K1";
  endpoints.eachRow((row, rowNumber) => {
    if (rowNumber > 1) row.getCell(7).font = { color: { argb: row.getCell(7).value === "PASS" ? "FF008000" : "FFFF0000" } };
  });
  const cleanupSheet = workbook.addWorksheet("Cleanup");
  cleanupSheet.columns = [
    { header: "Collection", key: "collection", width: 34 },
    { header: "Document ID", key: "id", width: 40 },
    { header: "Status", key: "status", width: 15 },
    { header: "Message", key: "message", width: 65 },
  ];
  cleanups.forEach((item) => cleanupSheet.addRow(item));
  cleanupSheet.getRow(1).font = { bold: true };
  await workbook.xlsx.writeFile(workbookPath);
  console.log(`Endpoint log: ${logPath}`);
  console.log(`Excel report: ${workbookPath}`);
  console.log(`Endpoint checks: ${passed} passed, ${failed} failed, ${results.length} total`);
  console.log(`Cleanup entries: ${cleanups.length}`);
  if (failed || cleanups.some((item) => item.status === "failed")) process.exitCode = 1;
}
