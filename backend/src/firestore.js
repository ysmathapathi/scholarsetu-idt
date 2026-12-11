import { applicationDefault, getApps, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

export class FirestoreStore {
  constructor(firestore) {
    this.firestore = firestore;
  }

  async get(collection, id) {
    const snapshot = await this.firestore.collection(collection).doc(id).get();
    return snapshot.exists ? { id: snapshot.id, ...snapshot.data() } : null;
  }

  async create(collection, id, data) {
    await this.firestore.collection(collection).doc(id).create(data);
    return { id, ...data };
  }

  async set(collection, id, data) {
    await this.firestore.collection(collection).doc(id).set(data);
    return { id, ...data };
  }

  async setMany(collection, documents) {
    for (let offset = 0; offset < documents.length; offset += 400) {
      const batch = this.firestore.batch();
      const chunk = documents.slice(offset, offset + 400);
      for (const { id, ...data } of chunk) {
        batch.set(this.firestore.collection(collection).doc(id), data);
      }
      await batch.commit();
    }
  }

  async update(collection, id, data) {
    await this.firestore.collection(collection).doc(id).update(data);
    return this.get(collection, id);
  }

  async delete(collection, id) {
    await this.firestore.collection(collection).doc(id).delete();
  }

  async list(collection) {
    const snapshot = await this.firestore.collection(collection).get();
    return snapshot.docs.map((document) => ({ id: document.id, ...document.data() }));
  }

  async query(collection, field, operator, value) {
    const snapshot = await this.firestore.collection(collection).where(field, operator, value).get();
    return snapshot.docs.map((document) => ({ id: document.id, ...document.data() }));
  }

  async runTransaction(work) {
    return this.firestore.runTransaction((transaction) => work({
      get: async (collection, id) => {
        const reference = this.firestore.collection(collection).doc(id);
        const snapshot = await transaction.get(reference);
        return snapshot.exists ? { id: snapshot.id, ...snapshot.data() } : null;
      },
      create: (collection, id, data) => transaction.create(this.firestore.collection(collection).doc(id), data),
      set: (collection, id, data) => transaction.set(this.firestore.collection(collection).doc(id), data),
      update: (collection, id, data) => transaction.update(this.firestore.collection(collection).doc(id), data),
      delete: (collection, id) => transaction.delete(this.firestore.collection(collection).doc(id)),
    }));
  }
}

export function createFirestoreStore(environment = process.env) {
  if (!getApps().length) {
    const projectId = environment.FIREBASE_PROJECT_ID || environment.GOOGLE_CLOUD_PROJECT;
    initializeApp({
      credential: applicationDefault(),
      ...(projectId ? { projectId } : {}),
    });
  }
  return new FirestoreStore(getFirestore());
}
