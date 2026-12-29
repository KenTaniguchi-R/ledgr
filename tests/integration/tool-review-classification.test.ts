import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { LedgrDb } from "@/db";
import { bankConnections, households, transactions } from "@/db/schema";
import { applyClassificationDecision, CLASSIFICATION_PRIORITY } from "@/lib/categorization/decision-writer";
import { withHousehold } from "@/lib/household-context";
import * as categoryQueries from "@/queries/categories";
import * as transactionQueries from "@/queries/transactions";
import {
  insertAccount,
  insertCategory,
  insertCategoryGroup,
  insertHousehold,
  insertMerchant,
  insertTransaction,
  insertTransactionSplit,
} from "./helpers";
import { createTestDb } from "./setup";

let db: LedgrDb;
vi.mock("@/db", () => ({ get db() { return db; } }));
vi.mock("@/lib/auth/session", () => ({ getHouseholdId: vi.fn() }));

const TOKEN = "test-machine-token-with-at-least-32-characters";
const reviewRoute = () => import("@/app/api/tools/review-queue/route");
const categoriesRoute = () => import("@/app/api/tools/categories/route");

function machineRequest(path: string) {
  return new Request(`http://localhost/api/tools/${path}`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
}

describe("read-only classification tools", () => {
  let close: () => Promise<void>;
  let householdId: string;
  let otherHouseholdId: string;

  beforeAll(async () => {
    ({ db, close } = await createTestDb());
    ({ householdId: otherHouseholdId } = await insertHousehold(db, "Other household"));
  });

  beforeEach(async () => {
    ({ householdId } = await insertHousehold(db));
    vi.stubEnv("FINANCE_TOOL_API_ENABLED", "true");
    vi.stubEnv("FINANCE_TOOL_API_TOKEN", TOKEN);
    vi.stubEnv("FINANCE_TOOL_HOUSEHOLD_ID", householdId);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await close?.();
  });

  it("matches the Review count and population across dates and classification states", async () => {
    const { GET } = await reviewRoute();
    const connectionId = "private-bank-connection";
    await db.insert(bankConnections).values({
      id: connectionId, householdId, provider: "plaid", credential: "private-credential",
    });
    const { accountId } = await insertAccount(db, householdId, { bankConnectionId: connectionId });
    const other = await insertAccount(db, otherHouseholdId);
    const { groupId } = await insertCategoryGroup(db, householdId);
    const { categoryId } = await insertCategory(db, householdId, groupId, { name: "Groceries" });
    const { groupId: foreignGroupId } = await insertCategoryGroup(db, otherHouseholdId);
    const { categoryId: foreignCategoryId } = await insertCategory(db, otherHouseholdId, foreignGroupId);
    const { merchantId: foreignMerchantId } = await insertMerchant(db, otherHouseholdId);
    await insertTransaction(db, otherHouseholdId, other.accountId, {
      merchantId: foreignMerchantId,
      categoryId: foreignCategoryId,
    });
    const { merchantId } = await insertMerchant(db, householdId, { name: "Market" });
    const insert = (values: Partial<typeof transactions.$inferInsert> = {}) =>
      insertTransaction(db, householdId, accountId, values);

    const oldDate = new Date(Date.now() - 200 * 86_400_000).toISOString().slice(0, 10);
    const candidate = await insert({ date: oldDate, name: "Market purchase", merchantId, normalizedAmount: -1250 });
    const assigned = await insert({ categoryId, categorySource: "rule" });
    const manualClear = await insert({ categoryId, reviewed: true });
    await applyClassificationDecision(householdId, {
      transactionId: manualClear.transactionId,
      categoryId: null,
      source: "manual",
      decisionPriority: CLASSIFICATION_PRIORITY.manual,
      evidence: { version: 1, kind: "manual", trigger: "single", category: null },
      reviewed: false,
    }, db);
    const pending = await insert({ pending: true });
    const transfer = await insert({ isTransfer: true, transferSource: "investment_account" });
    const suggested = await insert({ transferSource: "suggested" });
    const split = await insert();
    await insertTransactionSplit(db, split.transactionId, categoryId, 1000);
    const mismatched = await insert({ categoryId: foreignCategoryId });
    await insert({ reviewed: true });
    await insert({ isHidden: true });
    await insert({ deletedAt: new Date() });

    const filters = { reviewed: false };
    const expected = await withHousehold(householdId, async (tx) => ({
      summary: await transactionQueries.getTransactionSummary(householdId, filters, tx),
      page: await transactionQueries.getTransactions(householdId, filters, 50, null, tx),
    }), db);
    const response = await GET(machineRequest("review-queue"));
    expect(response.status).toBe(200);
    const page = await response.json();
    expect(page.totalUnreviewed).toBe(8);
    expect(page.totalUnreviewed).toBe(expected.summary.count);
    expect(page.transactions.map((row: { id: string }) => row.id)).toEqual(
      expected.page.rows.map((row) => row.id),
    );
    expect(page.nextCursor).toBeNull();
    expect(page.transactions).toEqual(expect.arrayContaining([
      {
        id: candidate.transactionId, date: oldDate, name: "Market purchase", amountCents: -1250,
        currency: "USD", merchantId, merchantName: "Market", categoryId: null, categoryName: null,
        categorySource: null, pending: false, isTransfer: false, transferSource: null,
        hasSplits: false, classificationEligible: true,
      },
      expect.objectContaining({ id: assigned.transactionId, categoryId, categoryName: "Groceries", categorySource: "rule", classificationEligible: false }),
      expect.objectContaining({ id: manualClear.transactionId, categoryId: null, categorySource: "manual", classificationEligible: false }),
      expect.objectContaining({ id: pending.transactionId, pending: true, classificationEligible: false }),
      expect.objectContaining({ id: transfer.transactionId, isTransfer: true, transferSource: "investment_account", classificationEligible: false }),
      expect.objectContaining({ id: suggested.transactionId, isTransfer: false, transferSource: "suggested", classificationEligible: false }),
      expect.objectContaining({ id: split.transactionId, hasSplits: true, classificationEligible: false }),
      expect.objectContaining({ id: mismatched.transactionId, categoryId: null, categoryName: null, merchantId: null, merchantName: null, classificationEligible: false }),
    ]));
    const serialized = JSON.stringify(page);
    for (const value of [householdId, connectionId, "private-credential", foreignCategoryId, foreignMerchantId]) {
      expect(serialized).not.toContain(value);
    }
    const [clear] = await db.select().from(transactions).where(eq(transactions.id, manualClear.transactionId));
    expect(clear).toMatchObject({ reviewed: false, categoryId: null, categorySource: "manual" });
  });

  it("paginates deterministically across equal dates and returns the full count on each page", async () => {
    const { GET } = await reviewRoute();
    const { accountId } = await insertAccount(db, householdId);
    const ids = Array.from({ length: 51 }, (_, index) => `review-${String(index).padStart(2, "0")}`).reverse();
    await db.insert(transactions).values(ids.map((id) => ({
      id, householdId, accountId, date: "2026-05-01", name: id, originalName: id,
      amount: 100, normalizedAmount: -100,
    })));

    const first = await (await GET(machineRequest("review-queue"))).json();
    expect(first.totalUnreviewed).toBe(51);
    expect(first.transactions.map((row: { id: string }) => row.id)).toEqual(ids.slice(0, 25));
    expect(first.nextCursor).toEqual(expect.any(String));

    const params = new URLSearchParams({ cursor: first.nextCursor, limit: "50" });
    const second = await (await GET(machineRequest(`review-queue?${params}`))).json();
    expect(second.totalUnreviewed).toBe(51);
    expect(second.transactions.map((row: { id: string }) => row.id)).toEqual(ids.slice(25));
    expect(second.nextCursor).toBeNull();
  });

  it("returns only the household taxonomy and its classification semantics", async () => {
    const { GET } = await categoriesRoute();
    const { groupId } = await insertCategoryGroup(db, householdId, { name: "Income" });
    const category = {
      name: "Payroll", isIncome: true, isSystem: true,
      includeTransferInSpending: false, includeTransferInCashFlow: true,
    };
    const { categoryId } = await insertCategory(db, householdId, groupId, { ...category, icon: "Banknote" });
    const { groupId: otherGroup } = await insertCategoryGroup(db, otherHouseholdId);
    await insertCategory(db, otherHouseholdId, otherGroup);
    await insertCategory(db, otherHouseholdId, groupId, { name: "Foreign category in owned group" });

    const response = await GET(machineRequest("categories"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ groups: [{
      id: groupId, name: "Income", categories: [{ id: categoryId, ...category }],
    }] });
  });

  it.each(["review-queue", "categories"] as const)("enforces PostgreSQL read-only mode for %s", async (path) => {
    const { GET } = await (path === "review-queue" ? reviewRoute() : categoriesRoute());
    const id = `must-not-persist-${path}`;
    let writeError: unknown;
    async function attemptWrite(tx?: LedgrDb): Promise<never> {
      try {
        await tx!.insert(households).values({ id, name: "Must not persist" });
      } catch (error) {
        writeError = error;
        throw error;
      }
      throw new Error("PostgreSQL accepted the write");
    }
    if (path === "review-queue") {
      vi.spyOn(transactionQueries, "getTransactions").mockImplementationOnce((...args) => attemptWrite(args[4]));
    } else {
      vi.spyOn(categoryQueries, "getCategories").mockImplementationOnce((...args) => attemptWrite(args[1]));
    }

    const response = await GET(machineRequest(path));
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "internal_error", message: "Internal server error" });
    expect(writeError).toMatchObject({ cause: { code: "25006" } });
    expect(await db.select().from(households).where(eq(households.id, id))).toEqual([]);
  });
});
