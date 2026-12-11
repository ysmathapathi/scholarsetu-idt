import assert from "node:assert/strict";
import { test } from "node:test";
import { FirestoreStore } from "../src/firestore.js";

class MockFirestore {
  collections = new Map();

  collection(name) {
    if (!this.collections.has(name)) this.collections.set(name, new Map());
    const documents = this.collections.get(name);
    const reference = (id) => ({
      id,
      get: async () => ({
        id,
        exists: documents.has(id),
        data: () => documents.get(id),
      }),
      create: async (data) => {
        if (documents.has(id)) {
          const error = new Error("Document already exists");
          error.code = 6;
          throw error;
        }
        documents.set(id, structuredClone(data));
      },
      set: async (data) => documents.set(id, structuredClone(data)),
      update: async (data) => {
        if (!documents.has(id)) throw new Error("Document not found");
        documents.set(id, { ...documents.get(id), ...structuredClone(data) });
      },
      delete: async () => documents.delete(id),
    });

    return {
      doc: reference,
      get: async () => ({
        docs: [...documents].map(([id, data]) => ({
          id,
          data: () => structuredClone(data),
        })),
      }),
      where: (field, operator, value) => ({
        get: async () => ({
          docs: [...documents]
            .filter(([, data]) => operator === "==" && data[field] === value)
            .map(([id, data]) => ({ id, data: () => structuredClone(data) })),
        }),
      }),
    };
  }

  batch() {
    const writes = [];
    return {
      set: (reference, data) => writes.push(() => reference.set(data)),
      commit: async () => Promise.all(writes.map((write) => write())),
    };
  }

  async runTransaction(work) {
    return work({
      get: async (reference) => reference.get(),
      create: (reference, data) => reference.create(data),
      set: (reference, data) => reference.set(data),
      update: (reference, data) => reference.update(data),
      delete: (reference) => reference.delete(),
    });
  }
}

test("Firestore adapter maps document and transaction operations", async () => {
  const store = new FirestoreStore(new MockFirestore());
  await store.create("users", "user-1", { email: "student@example.com", role: "student" });
  assert.deepEqual(await store.get("users", "user-1"), {
    id: "user-1",
    email: "student@example.com",
    role: "student",
  });
  assert.equal((await store.query("users", "role", "==", "student")).length, 1);
  assert.equal((await store.list("users")).length, 1);

  await store.runTransaction(async (transaction) => {
    await transaction.update("users", "user-1", { role: "admin" });
    await transaction.create("audit_log", "event-1", { action: "user.promoted" });
  });
  assert.equal((await store.get("users", "user-1")).role, "admin");
  assert.equal((await store.get("audit_log", "event-1")).action, "user.promoted");

  await store.setMany("discoveries", [
    { id: "discovery-1", title: "First" },
    { id: "discovery-2", title: "Second" },
  ]);
  assert.equal((await store.list("discoveries")).length, 2);
});
