import { hashPassword, hashToken } from "../src/credentials.js";
import { createFirestoreStore } from "../src/firestore.js";

const email = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
const password = process.env.ADMIN_PASSWORD || "";

if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  throw new Error("Set ADMIN_EMAIL to the administrator account email.");
}

const store = createFirestoreStore();
const id = hashToken(email);
const existing = await store.get("users", id);

if (existing) {
  await store.update("users", id, { role: "admin" });
  console.log(`Administrator role granted to ${email}.`);
} else {
  if (password.length < 8 || password.length > 1024 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    throw new Error("For a new account, set ADMIN_PASSWORD (8+ characters including a letter and a number).");
  }
  await store.create("users", id, {
    email,
    name: email.split("@")[0],
    passwordHash: await hashPassword(password),
    role: "admin",
    createdAt: new Date().toISOString(),
  });
  await store.set("profiles", id, {});
  console.log(`Administrator account created for ${email}.`);
}
