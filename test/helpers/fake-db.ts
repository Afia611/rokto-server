import { ObjectId } from "mongodb";

/**
 * Minimal in-memory stand-in for the MongoDB driver, covering only the
 * operations and operators used by blood-donation-server. It lets the HTTP
 * integration tests exercise the real routes and middleware without a live
 * database or credentials.
 */

export type StoredDocument = { _id: ObjectId | string } & Record<string, unknown>;

function valuesEqual(left: unknown, right: unknown): boolean {
  if (left instanceof ObjectId && right instanceof ObjectId) {
    return left.equals(right);
  }
  if (left instanceof Date && right instanceof Date) {
    return left.getTime() === right.getTime();
  }
  return left === right;
}

function matchesCondition(value: unknown, condition: unknown): boolean {
  if (condition instanceof RegExp) {
    return typeof value === "string" && condition.test(value);
  }
  if (condition instanceof ObjectId || condition instanceof Date) {
    return valuesEqual(value, condition);
  }
  if (condition !== null && typeof condition === "object") {
    const operators = condition as Record<string, unknown>;
    const keys = Object.keys(operators);
    const isOperatorObject =
      keys.length > 0 && keys.every((key) => key.startsWith("$"));
    if (isOperatorObject) {
      return keys.every((operator) => {
        const operand = operators[operator];
        switch (operator) {
          case "$ne":
            return !valuesEqual(value, operand);
          case "$in":
            return (
              Array.isArray(operand) &&
              operand.some((candidate) => valuesEqual(value, candidate))
            );
          case "$regex": {
            if (typeof value !== "string") return false;
            const flags =
              typeof operators.$options === "string"
                ? operators.$options
                : undefined;
            return new RegExp(String(operand), flags).test(value);
          }
          case "$options":
            return true;
          default:
            throw new Error(`FakeDb does not support operator ${operator}`);
        }
      });
    }
  }
  return valuesEqual(value, condition);
}

export function matchesFilter(
  document: StoredDocument,
  filter: Record<string, unknown>,
): boolean {
  for (const [key, condition] of Object.entries(filter)) {
    if (key === "$or") {
      if (
        !Array.isArray(condition) ||
        !condition.some((clause) =>
          matchesFilter(document, clause as Record<string, unknown>),
        )
      ) {
        return false;
      }
    } else if (key === "$and") {
      if (
        !Array.isArray(condition) ||
        !condition.every((clause) =>
          matchesFilter(document, clause as Record<string, unknown>),
        )
      ) {
        return false;
      }
    } else if (!matchesCondition(document[key], condition)) {
      return false;
    }
  }
  return true;
}

function compareValues(left: unknown, right: unknown): number {
  if (valuesEqual(left, right)) return 0;
  if (left === undefined || left === null) return -1;
  if (right === undefined || right === null) return 1;
  if (left instanceof Date && right instanceof Date) {
    return left.getTime() - right.getTime();
  }
  if (left instanceof ObjectId && right instanceof ObjectId) {
    const leftHex = left.toHexString();
    const rightHex = right.toHexString();
    return leftHex === rightHex ? 0 : leftHex < rightHex ? -1 : 1;
  }
  if (typeof left === "number" && typeof right === "number") {
    return left - right;
  }
  const leftText = String(left);
  const rightText = String(right);
  return leftText === rightText ? 0 : leftText < rightText ? -1 : 1;
}

class FakeCursor {
  private documents: StoredDocument[];

  constructor(documents: StoredDocument[]) {
    this.documents = [...documents];
  }

  sort(spec: Record<string, 1 | -1>): this {
    const entries = Object.entries(spec);
    this.documents.sort((left, right) => {
      for (const [key, direction] of entries) {
        const result = compareValues(left[key], right[key]);
        if (result !== 0) return result * direction;
      }
      return 0;
    });
    return this;
  }

  skip(count: number): this {
    this.documents = this.documents.slice(count);
    return this;
  }

  limit(count: number): this {
    this.documents = this.documents.slice(0, count);
    return this;
  }

  async toArray(): Promise<StoredDocument[]> {
    return this.documents.map((document) => ({ ...document }));
  }
}

export class FakeCollection {
  docs: StoredDocument[] = [];
  indexes: { key: Record<string, 1 | -1>; name?: string }[] = [];

  async createIndexes(
    indexes: { key: Record<string, 1 | -1>; name?: string }[],
  ): Promise<string[]> {
    this.indexes.push(...indexes);
    return indexes.map((index) => index.name ?? "");
  }

  async findOne(
    filter: Record<string, unknown>,
  ): Promise<StoredDocument | null> {
    const found = this.docs.find((document) => matchesFilter(document, filter));
    return found ? { ...found } : null;
  }

  find(filter: Record<string, unknown>): FakeCursor {
    return new FakeCursor(
      this.docs.filter((document) => matchesFilter(document, filter)),
    );
  }

  async countDocuments(filter: Record<string, unknown> = {}): Promise<number> {
    return this.docs.filter((document) => matchesFilter(document, filter))
      .length;
  }

  async insertOne(document: Record<string, unknown>): Promise<{ insertedId: ObjectId | string }> {
    const insertedId =
      document._id instanceof ObjectId || typeof document._id === "string"
        ? document._id
        : new ObjectId();
    this.docs.push({ ...document, _id: insertedId });
    return { insertedId };
  }

  async deleteOne(
    filter: Record<string, unknown>,
  ): Promise<{ deletedCount: number }> {
    const index = this.docs.findIndex((document) =>
      matchesFilter(document, filter),
    );
    if (index === -1) return { deletedCount: 0 };
    this.docs.splice(index, 1);
    return { deletedCount: 1 };
  }

  async findOneAndUpdate(
    filter: Record<string, unknown>,
    update: { $set?: Record<string, unknown> },
  ): Promise<StoredDocument | null> {
    const index = this.docs.findIndex((document) =>
      matchesFilter(document, filter),
    );
    const current = index === -1 ? undefined : this.docs[index];
    if (!current) return null;
    const next: StoredDocument = { ...current, ...(update.$set ?? {}) };
    this.docs[index] = next;
    return { ...next };
  }

  async updateOne(
    filter: Record<string, unknown>,
    update: { $set?: Record<string, unknown> },
  ): Promise<{ matchedCount: number; modifiedCount: number }> {
    const index = this.docs.findIndex((document) =>
      matchesFilter(document, filter),
    );
    const current = index === -1 ? undefined : this.docs[index];
    if (!current) return { matchedCount: 0, modifiedCount: 0 };
    this.docs[index] = { ...current, ...(update.$set ?? {}) };
    return { matchedCount: 1, modifiedCount: 1 };
  }

  async deleteMany(
    filter: Record<string, unknown>,
  ): Promise<{ deletedCount: number }> {
    const before = this.docs.length;
    this.docs = this.docs.filter(
      (document) => !matchesFilter(document, filter),
    );
    return { deletedCount: before - this.docs.length };
  }
}

export class FakeDb {
  private readonly collections = new Map<string, FakeCollection>();
  pingFails = false;

  collection(name: string): FakeCollection {
    let collection = this.collections.get(name);
    if (!collection) {
      collection = new FakeCollection();
      this.collections.set(name, collection);
    }
    return collection;
  }

  async command(_command: { ping?: number }): Promise<{ ok: number }> {
    if (this.pingFails) {
      throw new Error("Simulated MongoDB ping failure");
    }
    return { ok: 1 };
  }

  reset(): void {
    this.collections.clear();
    this.pingFails = false;
  }
}
