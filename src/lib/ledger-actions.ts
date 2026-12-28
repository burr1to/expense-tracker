import { NextResponse } from "next/server";
import { z } from "zod";
import type { Prisma } from "../generated/prisma/client";
import { getPrisma } from "./prisma";
import { hashPin, verifyPin } from "./pin";
import { ACCOUNT_TAIL_PATTERN, CASH_PROVIDER, paymentAccountLabel, paymentAccountProviderError } from "./payment-accounts";
import { diffFields, DUE_KIND_LABELS, periodText, type ActivityChange, type ActivityDraft } from "./activity-log";
import { recordActivity } from "./activity-recorder";
import { STORAGE_PERIOD_KEY } from "./period";
import { ALL_SPENDING_CATEGORY, ALL_SPENDING_LABEL } from "./budgets";
import { festivalLabel, parseFestivalPeriodKey } from "./festivals";
import { removeStoredReceipts, verifyStoredReceipt } from "./receipt-storage";
import { serverErrorResponse } from "./user-messages";
import { KATHMANDU_BOUNDS } from "./kathmandu-locations";
import { expectedAccountBalanceThrough } from "./account-balances";
import { asDate, dateOnly, loadLedger, serialize } from "./ledger-snapshot";
import { CATEGORIES, importedCategoryColor, isLoanCategory, LOAN_CATEGORY_ID, SUBCATEGORIES } from "./categories";
import { dueDirection, dueOpeningMovement, dueOpeningRequestId, dueRepaymentMovement, isDebtKind } from "./dues";
import { linkedLoanSubcategory, linkMakesLoan, openingLinkKind, settlementLinkKind } from "./due-links";
import { MAX_SPLIT_PEOPLE, samePerson, splitDueDate, splitDueTitle } from "./split-bill";
import { CATEGORY_ICON_NAMES } from "./category-icons";
import { IMPORT_BATCH_SIZE } from "./import-job";
import { todayInput } from "./dates";
import { canPostOnAccount, HOUSEHOLD_INVITE_PARAM } from "./household";
import { householdInviteToken, isHouseholdInviteToken } from "./household-invite";
import { pinPausedMessage, pinRetryAfterSeconds, recordPinFailure } from "./pin-attempts";
import { BULK_EDIT_LIMIT } from "./bulk-edit";
import { GROUP_ASSIGN_LIMIT, groupIconLabel, TRANSACTION_GROUP_ICON_NAMES } from "./transaction-groups";
import { escapeHtml, sendLedgerEmail } from "./outbound-mail";
import { sendReminderEmail } from "./reminder-mail";
import { dateOnlyInTimeZone, firstRecurringOccurrence, latestDueOccurrence, nextRecurringOccurrence, recurrenceLabel } from "./recurrence";
import type { CategoryIconName, DueKind, LedgerTransaction, PaymentAccount, RecurrenceUnit } from "../types";


const locationSchema = z.object({
  label: z.string().trim().min(1).max(120),
  address: z.string().trim().max(240),
  latitude: z.number().min(KATHMANDU_BOUNDS.south).max(KATHMANDU_BOUNDS.north),
  longitude: z.number().min(KATHMANDU_BOUNDS.west).max(KATHMANDU_BOUNDS.east),
  accuracy: z.number().int().positive().max(100_000).nullable(),
  source: z.enum(["pin", "search", "current_location", "saved"]),
  savedPlaceId: z.string().nullable(),
}).nullable();
const savedPlaceSchema = z.object({
  name: z.string().trim().min(1).max(60),
  icon: z.enum(["pin", "home", "work", "food", "shopping", "health", "favorite"]),
  address: z.string().trim().max(240),
  latitude: z.number().min(KATHMANDU_BOUNDS.south).max(KATHMANDU_BOUNDS.north),
  longitude: z.number().min(KATHMANDU_BOUNDS.west).max(KATHMANDU_BOUNDS.east),
});
const transactionSchema = z.object({
  kind: z.enum(["income", "expense"]), category: z.string().min(1).max(80), amountMinor: z.number().int().positive(),
  occurredOn: z.string().date(), note: z.string().max(240), subcategory: z.string().trim().max(80).nullable(),
  area: z.string().trim().max(120).nullable(), paymentMode: z.enum(["cash", "cheque", "online"]), paymentAccountId: z.string().nullable(),
  shared: z.boolean().optional(),
  location: locationSchema.optional(),
}).superRefine((value, context) => paymentAccountRule(value, context));
function paymentAccountRule(value: { paymentMode: string; paymentAccountId: string | null }, context: z.RefinementCtx) {
  if (value.paymentMode === "online" && !value.paymentAccountId) context.addIssue({ code: "custom", path: ["paymentAccountId"], message: "Choose an online payment account." });
  if (value.paymentMode !== "online" && value.paymentAccountId) context.addIssue({ code: "custom", path: ["paymentAccountId"], message: "Payment accounts can only be used with online payments." });
}
const receiptSchema = z.object({ name: z.string().trim().min(1).max(120), mimeType: z.enum(["image/jpeg", "image/png", "image/webp", "application/pdf"]), size: z.number().int().positive().max(3 * 1024 * 1024), storagePath: z.string().min(1).max(300) });
// clientRequestId is made once per new-entry sheet; prefixes the server writes itself (due-open:, split:) are reserved.
// zod's extend drops the base schema's refinements, so the payment-account rule is applied again.
// groupId left out keeps an edited entry's group; null takes it out of its group.
const savedTransactionSchema = transactionSchema.extend({ groupId: z.string().min(1).max(64).nullable().optional(), receipt: receiptSchema.optional(), removeReceipt: z.boolean().optional(), clientRequestId: z.string().trim().min(8).max(100).refine((value) => !/^(due-open|split):/.test(value), "Invalid request id.").optional() }).superRefine((value, context) => paymentAccountRule(value, context));
// One set of changes applied to many entries; a field left out keeps each entry's own value.
const bulkTransactionEditSchema = z.object({
  ids: z.array(z.string().min(1).max(64)).min(1).max(BULK_EDIT_LIMIT).refine((ids) => new Set(ids).size === ids.length, "Each transaction can only be edited once."),
  changes: z.object({
    category: z.object({ kind: z.enum(["income", "expense"]), category: z.string().min(1).max(80), subcategory: z.string().trim().max(80).nullable() }).optional(),
    occurredOn: z.string().date().optional(),
    payment: z.object({ paymentMode: z.enum(["cash", "cheque", "online"]), paymentAccountId: z.string().nullable() }).superRefine((value, context) => paymentAccountRule(value, context)).optional(),
  }).refine((changes) => Boolean(changes.category || changes.occurredOn || changes.payment), "Choose something to change."),
});
const transactionGroupSchema = z.object({
  name: z.string().trim().min(1, "Give the group a name.").max(60),
  icon: z.enum(TRANSACTION_GROUP_ICON_NAMES),
  startOn: z.string().date().nullable(),
  endOn: z.string().date().nullable(),
  note: z.string().trim().max(240),
}).refine((value) => !value.startOn || !value.endOn || value.endOn >= value.startOn, { message: "The end date is before the start date.", path: ["endOn"] });
// Puts entries into one group, or takes them out of theirs with null.
const transactionGroupAssignSchema = z.object({
  groupId: z.string().min(1).max(64).nullable(),
  ids: z.array(z.string().min(1).max(64)).min(1).max(GROUP_ASSIGN_LIMIT).refine((ids) => new Set(ids).size === ids.length, "Each transaction can only be listed once."),
});
const receiptSplitTransactionSchema = transactionSchema.refine((transaction) => transaction.kind === "expense", { message: "Receipt scans can only create expenses.", path: ["kind"] });
const receiptSplitSchema = z.object({
  receipt: receiptSchema.extend({ mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]) }),
  totalMinor: z.number().int().positive(),
  transactions: z.array(receiptSplitTransactionSchema).min(1).max(20),
});
// A festival key must name a known season and year, or periodBounds would throw on every client that loads it.
const budgetPeriodKey = z.string().regex(STORAGE_PERIOD_KEY).refine((key) => !key.startsWith("FEST:") || parseFestivalPeriodKey(key) !== null, "Choose a festival season from the list.");
const budgetSchema = z.object({ monthKey: budgetPeriodKey, category: z.string().min(1).max(80), amountMinor: z.number().int().positive(), shared: z.boolean().optional() });
const budgetBatchSchema = z.object({
  monthKey: budgetPeriodKey,
  budgets: z.array(budgetSchema.omit({ monthKey: true })).min(1, "Choose at least one budget to save.").max(60),
}).superRefine((value, context) => {
  const seen = new Set<string>();
  value.budgets.forEach((budget, index) => {
    if (seen.has(budget.category)) context.addIssue({ code: "custom", path: ["budgets", index, "category"], message: "Each category can only have one budget per period." });
    seen.add(budget.category);
  });
});
/** `Budget.scope`: festival envelopes are keyed `FEST:<season>-<year>`; everything else is a month. */
const budgetScopeOf = (monthKey: string) => monthKey.startsWith("FEST:") ? "festival" : "month";
/** "October 2026", or a festival season by its own name ("Dashain–Tihar 2083"). */
const budgetPeriodText = (monthKey: string) => { const festival = parseFestivalPeriodKey(monthKey); return festival ? festivalLabel(festival.festival, festival.bsYear) : periodText(monthKey); };
/** Budgets cover spending: All spending, built-in expense categories (never loans) and the user's own expense categories. */
async function assertBudgetCategories(db: ReturnType<typeof getPrisma>, userId: string, categories: readonly string[], message: string) {
  const custom = await db.customCategory.findMany({ where: { userId, kind: { in: ["expense", "both"] } }, select: { id: true } });
  const allowed = new Set([ALL_SPENDING_CATEGORY, ...CATEGORIES.filter((category) => (category.kind === "expense" || category.kind === "both") && !isLoanCategory(category.id)).map((category) => category.id), ...custom.map((category) => category.id)]);
  if (categories.some((category) => !allowed.has(category))) throw new Error(message);
}
const recurringSchema = z.object({
  kind: z.enum(["income", "expense"]),
  category: z.string().min(1).max(80),
  amountMinor: z.number().int().positive(),
  paymentAccountId: z.string().nullable().optional(),
  note: z.string().max(240),
  tags: z.array(z.string().max(40)).max(8),
  recurrenceUnit: z.enum(["day", "week", "month", "year"]),
  recurrenceInterval: z.number().int().min(1).max(365),
  startOn: z.string().date(),
  active: z.boolean().optional(),
}).superRefine((value, context) => {
  const maximum = value.recurrenceUnit === "day" ? 365 : value.recurrenceUnit === "week" ? 52 : value.recurrenceUnit === "month" ? 12 : 5;
  if (value.recurrenceInterval > maximum) context.addIssue({ code: "custom", path: ["recurrenceInterval"], message: `This schedule cannot repeat more than every ${maximum} ${value.recurrenceUnit}s.` });
});
// Confirming may adjust this one occurrence; anything left out comes from the schedule. `dueOn` is the occurrence the user saw.
const recurringConfirmSchema = z.object({
  dueOn: z.string().date().optional(),
  amountMinor: z.number().int().positive().optional(),
  occurredOn: z.string().date().optional(),
  paymentMode: z.enum(["cash", "cheque", "online"]).optional(),
  paymentAccountId: z.string().nullable().optional(),
}).superRefine((value, context) => {
  if (value.paymentMode === "online" && !value.paymentAccountId) context.addIssue({ code: "custom", path: ["paymentAccountId"], message: "Choose an online payment account." });
  if (value.paymentMode !== "online" && value.paymentAccountId) context.addIssue({ code: "custom", path: ["paymentAccountId"], message: "Payment accounts can only be used with online payments." });
});
const recurringUndoSchema = z.object({ previousDueOn: z.string().date(), transactionId: z.string().min(1).nullable().optional() });
const RECURRING_MOVED_ON = "This recurring entry has changed since, so it can’t be undone here. Edit it on Plan instead.";
const goalSchema = z.object({ name: z.string().trim().min(1).max(80), targetMinor: z.number().int().positive(), savedMinor: z.number().int().min(0), targetDate: z.string().date().nullable() });
const categoryIconSchema = z.enum(CATEGORY_ICON_NAMES);
const categorySchema = z.object({ name: z.string().trim().min(1).max(30), kind: z.enum(["income", "expense", "both"]), color: z.string().regex(/^#[0-9a-fA-F]{6}$/), icon: categoryIconSchema.default("tag") });
const subcategorySchema = z.object({ categoryId: z.string().min(1).max(80), name: z.string().trim().min(1).max(80), icon: categoryIconSchema });
const importedCategorySchema = z.object({ key: z.string().startsWith("csv:").max(80), name: z.string().trim().min(1).max(30), kind: z.enum(["income", "expense", "both"]), icon: categoryIconSchema.default("tag") });
const importedSubcategorySchema = z.object({ key: z.string().startsWith("csvsub:").max(250), category: z.string().min(1).max(80), name: z.string().trim().min(1).max(80), icon: categoryIconSchema.default("tag") });
const transactionImportPayloadSchema = z.object({
  transactions: z.array(transactionSchema).max(1000),
  newCategories: z.array(importedCategorySchema).max(100),
  newSubcategories: z.array(importedSubcategorySchema).max(250).default([]),
}).superRefine((value, context) => {
  const keys = new Set<string>();
  for (const [index, category] of value.newCategories.entries()) {
    if (keys.has(category.key)) context.addIssue({ code: "custom", path: ["newCategories", index, "key"], message: "Imported category keys must be unique." });
    keys.add(category.key);
  }
  const subcategoryKeys = new Set<string>();
  for (const [index, subcategory] of value.newSubcategories.entries()) {
    if (subcategoryKeys.has(subcategory.key)) context.addIssue({ code: "custom", path: ["newSubcategories", index, "key"], message: "Imported subcategory keys must be unique." });
    subcategoryKeys.add(subcategory.key);
  }
});
const transactionImportSchema = z.union([
  z.array(transactionSchema).max(1000).transform((transactions) => ({ transactions, newCategories: [], newSubcategories: [] })),
  transactionImportPayloadSchema,
]);
type ParsedTransactionImport = {
  transactions: z.infer<typeof transactionSchema>[];
  newCategories: z.infer<typeof importedCategorySchema>[];
  newSubcategories: z.infer<typeof importedSubcategorySchema>[];
};
const accountTailSchema = z.string().trim().regex(ACCOUNT_TAIL_PATTERN, "Enter the last 3 or 4 digits of the account number.").nullable();
const paymentAccountSchema = z.object({ type: z.enum(["mobile_banking", "esewa", "khalti", "connect_ips", "ime_pay", "cash", "other"]), provider: z.string().trim().min(1).max(100), label: z.string().trim().max(60), accountTail: accountTailSchema.optional(), balanceMinor: z.number().int(), balanceAsOf: z.string().date(), shared: z.boolean().optional() });
const accountBalanceSchema = z.object({ balanceMinor: z.number().int(), balanceAsOf: z.string().date() });
const accountReconciliationSchema = z.object({
  paymentAccountId: z.string().min(1),
  monthKey: z.string().regex(/^\d{4}-\d{2}$/),
  checkedOn: z.string().date(),
  actualBalanceMinor: z.number().int(),
  adjustmentNote: z.string().trim().max(300),
});
const resetReconciliationSchema = z.object({ confirmation: z.literal("RESET") });
const transferSchema = z.object({ fromAccountId: z.string().min(1), toAccountId: z.string().min(1), amountMinor: z.number().int().positive(), occurredOn: z.string().date(), note: z.string().trim().max(240), clientRequestId: z.string().trim().min(8).max(100).optional() }).superRefine((value, context) => {
  if (value.fromAccountId === value.toAccountId) context.addIssue({ code: "custom", path: ["toAccountId"], message: "Choose two different accounts." });
});
const profileSchema = z.object({ displayName: z.string().trim().min(1).max(50), currency: z.enum(["NPR", "USD", "AUD"]), hideAmounts: z.boolean(), autoLockMinutes: z.number().int().min(0).max(120), calendarSystem: z.enum(["AD", "BS"]), safeToSpendBufferMinor: z.number().int().min(0).max(1_000_000_000), emailReminders: z.boolean(), browserReminders: z.boolean() });
const dueSchema = z.object({ kind: z.enum(["payment", "receivable", "lent", "borrowed"]), title: z.string().trim().min(1).max(100), person: z.string().trim().max(80), amountMinor: z.number().int().positive(), category: z.string().min(1).max(80), occurredOn: z.string().date().nullable(), dueOn: z.string().date(), remindOn: z.string().date().nullable(), note: z.string().trim().max(300), annualRatePercent: z.number().min(0).max(200).nullable().optional(), receipt: receiptSchema.optional(), movement: z.string().min(1).max(64).optional(), linkTransactionId: z.string().min(1).max(64).optional() });
// Dues: where a repayment landed or left ("cash" when no account), and a request id so a retried save is recorded once.
// `linkTransactionId` settles with an entry already in the ledger instead of writing one.
const dueRequestIdSchema = z.string().trim().min(8).max(100);
const duePaymentSchema = z.object({ amountMinor: z.number().int().positive(), occurredOn: z.string().date(), note: z.string().trim().max(240), addToLedger: z.boolean(), paymentAccountId: z.string().min(1).max(64).nullable().optional(), clientRequestId: dueRequestIdSchema.optional(), linkTransactionId: z.string().min(1).max(64).optional() });
const dueCompleteSchema = z.object({ addToLedger: z.boolean(), occurredOn: z.string().date(), amountMinor: z.number().int().positive().optional(), paymentAccountId: z.string().min(1).max(64).nullable().optional(), clientRequestId: dueRequestIdSchema.optional(), linkTransactionId: z.string().min(1).max(64).optional() });
const splitBillSchema = z.object({
  clientRequestId: dueRequestIdSchema,
  totalMinor: z.number().int().positive(),
  myShareMinor: z.number().int().min(0),
  shares: z.array(z.object({ person: z.string().trim().min(1).max(80), amountMinor: z.number().int().positive() })).min(1).max(MAX_SPLIT_PEOPLE),
  category: z.string().min(1).max(80),
  occurredOn: z.string().date(),
  note: z.string().trim().max(120),
  paymentAccountId: z.string().min(1).max(64).nullable(),
}).superRefine((value, context) => {
  if (value.myShareMinor + value.shares.reduce((sum, share) => sum + share.amountMinor, 0) !== value.totalMinor) context.addIssue({ code: "custom", path: ["shares"], message: "The shares must add up to the bill total." });
  if (value.shares.some((share, index) => value.shares.findIndex((other) => samePerson(other.person, share.person)) !== index)) context.addIssue({ code: "custom", path: ["shares"], message: "Each person can appear only once." });
});
const isDuplicateRequest = (error: unknown) => typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "P2002";
/** An update whose conditions no longer matched any row. */
const isRecordGone = (error: unknown) => typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "P2025";
const pinSchema = z.string().regex(/^\d{4,6}$/, "PIN must contain 4 to 6 digits.");
const requestSchema = z.object({ action: z.string(), id: z.string().optional(), payload: z.unknown().optional() });

const TRANSACTION_UNDO_WINDOW_MS = 30_000;

function serializeImportJob(job: { id: string; status: string; totalRows: number; processedRows: number; error: string | null; createdAt: Date; completedAt: Date | null }) {
  return { id: job.id, status: job.status, totalRows: job.totalRows, processedRows: job.processedRows, error: job.error, createdAt: job.createdAt.toISOString(), completedAt: job.completedAt?.toISOString() ?? null };
}
const receiptData = async (receipt: z.infer<typeof receiptSchema>, id: string) => {
  await verifyStoredReceipt(receipt.storagePath, id, receipt.mimeType, receipt.size);
  return { name: receipt.name, mimeType: receipt.mimeType, size: receipt.size, storagePath: receipt.storagePath, data: null };
};


/** Changing or removing the PIN counts wrong guesses against the same limit as the lock screen. Returns the refusal, or null. */
async function checkCurrentPin(userId: string, currentPin: string | undefined, pinHash: string, failureTitle: string) {
  const retryAfter = await pinRetryAfterSeconds(userId);
  if (retryAfter) return NextResponse.json({ error: pinPausedMessage(retryAfter) }, { status: 429, headers: { "Retry-After": String(retryAfter) } });
  if (currentPin && await verifyPin(currentPin, pinHash)) return null;
  await recordPinFailure(userId, failureTitle, null);
  return NextResponse.json({ error: "Current PIN did not match." }, { status: 401 });
}

async function assertHouseholdAccount(actorId: string, paymentAccountId: string | null, shared: boolean) {
  if (!paymentAccountId) return;
  const db = getPrisma();
  const account = await db.paymentAccount.findFirst({ where: { id: paymentAccountId }, select: { userId: true, shared: true } });
  if (!account) throw new Error("Choose an online payment account.");
  if (account.userId === actorId) return;
  const actor = await db.householdMember.findFirst({
    where: { userId: actorId, status: "active" },
    select: { household: { select: { members: { where: { status: "active" }, select: { userId: true } } } } },
  });
  const peerIds = actor?.household.members.flatMap((member) => member.userId && member.userId !== actorId ? [member.userId] : []) ?? [];
  if (!canPostOnAccount(actorId, account, shared, peerIds)) throw new Error("A shared entry can only use an account both of you have marked as shared.");
}

/**
 * Every ledger write, for the signed-in app (POST /api/ledger) and for connected agents such as Muse
 * (the MCP write tools). Both go through the same validation, reconciliation locks and activity log.
 * `origin` is the app's own origin, used in emailed links. `agent` names the connected app making the change; it is recorded on each Logs entry.
 */
/**
 * `withLedger: false` skips reloading the whole ledger after the change: agents only read the
 * activity entries, so for them the reload is pure waste. The app's own screens keep it, since
 * they replace their copy of the ledger with what comes back.
 */
export async function runLedgerAction(id: string, body: unknown, options: { origin: string; agent?: string; withLedger?: boolean }): Promise<NextResponse> {
  try {
    const input = requestSchema.parse(body);
    const db = getPrisma();
    const recordId = input.id;
    // Each successful action reports what it did; the entries are written after the change and returned for toasts.
    // Descriptions run after the change has committed; one that fails is reported and skipped, never surfaced as a failed change.
    // A description may return null when the save changed nothing worth recording.
    const pendingActivity: (() => Promise<ActivityDraft | null>)[] = [];
    const log = (describe: () => Promise<ActivityDraft | null>) => { pendingActivity.push(describe); };
    const flushActivity = async () => {
      const drafts = await Promise.all(pendingActivity.splice(0).map(async (describe) => {
        try { return await describe(); }
        catch (error) { console.error("Could not describe a ledger change for Logs.", error); return null; }
      }));
      const recorded = drafts.filter((draft): draft is ActivityDraft => draft !== null);
      // A change a connected app made says so in Logs, so the user can find and undo it.
      return recordActivity(id, options.agent ? recorded.map((draft) => ({ ...draft, meta: { ...draft.meta, agent: options.agent! } })) : recorded);
    };
    let customCategoryNames: Map<string, string> | null = null;
    // Label lookups fall back instead of throwing, so describing a change can never fail a change that already happened.
    const categoryLabel = async (categoryId: string) => {
      const builtIn = CATEGORIES.find((category) => category.id === categoryId);
      if (builtIn) return builtIn.label;
      try {
        customCategoryNames ??= new Map((await db.customCategory.findMany({ where: { userId: id }, select: { id: true, name: true } })).map((category) => [category.id, category.name]));
      } catch { customCategoryNames = new Map(); }
      return customCategoryNames.get(categoryId) ?? "Uncategorised";
    };
    // Names for Logs are looked up once per id per request: a bulk edit of 500 entries over three
    // accounts asks the database three times, not 500. Descriptions all run after the change, so
    // one request never needs a name from before and after a rename.
    const accountNames = new Map<string, Promise<string>>();
    const accountName = async (accountId: string | null) => {
      if (!accountId) return null;
      let name = accountNames.get(accountId);
      if (!name) {
        name = db.paymentAccount.findFirst({ where: { id: accountId }, select: { type: true, provider: true, label: true } })
          .then((account) => account ? accountLabelOf(account) : "Removed account", () => "Account");
        accountNames.set(accountId, name);
      }
      return name;
    };
    const accountLabelOf = (account: { type: string; provider: string; label: string }) => paymentAccountLabel(account as unknown as PaymentAccount);
    const paymentText = async (mode: string, accountId: string | null) => mode === "online" ? await accountName(accountId) ?? "Online" : mode === "cheque" ? "Cheque" : "Cash";
    const groupNames = new Map<string, Promise<string>>();
    const groupName = async (groupId: string | null | undefined) => {
      if (!groupId) return null;
      let name = groupNames.get(groupId);
      if (!name) {
        name = db.transactionGroup.findFirst({ where: { id: groupId, userId: id }, select: { name: true } })
          .then((group) => group?.name ?? "Removed group", () => "Group");
        groupNames.set(groupId, name);
      }
      return name;
    };
    const assertOwnGroup = async (groupId: string | null | undefined) => {
      if (groupId && !await db.transactionGroup.findFirst({ where: { id: groupId, userId: id }, select: { id: true } })) throw new Error("This group no longer exists. Reload and choose another.");
    };
    // A record whose category was removed since can still be edited; only a category being chosen now has to exist and fit.
    const assertCategoryFits = async (kind: "income" | "expense", category: string, saved?: { kind: string; category: string } | null) => {
      if (saved?.kind === kind && saved.category === category) return;
      const builtIn = CATEGORIES.find((item) => item.id === category);
      const allowed = builtIn ? builtIn.kind === kind || builtIn.kind === "both" : Boolean(await db.customCategory.findFirst({ where: { id: category, userId: id, kind: { in: [kind, "both"] } }, select: { id: true } }));
      if (!allowed) throw new Error(`That category cannot be used for ${kind === "income" ? "income" : "expenses"}.`);
    };
    const entryLabel = async (entry: { note: string | null; category: string }) => entry.note?.trim() || await categoryLabel(entry.category);
    const kindNoun = (kind: string) => kind === "income" ? "income" : "an expense";
    const assertAccountDatesAreOpen = async (entries: readonly { paymentAccountId: string | null; occurredOn: string; createdAt?: string }[]) => {
      const now = new Date();
      const unique = [...new Map(entries.filter((entry) => entry.paymentAccountId).map((entry) => [`${entry.paymentAccountId}:${entry.occurredOn}:${entry.createdAt ?? "new"}`, entry])).values()];
      const accountIds = [...new Set(unique.map((entry) => entry.paymentAccountId!))];
      if (!accountIds.length) return;
      const reconciliations = await db.accountReconciliation.findMany({ where: { paymentAccountId: { in: accountIds } }, orderBy: { checkedOn: "desc" }, select: { paymentAccountId: true, checkedOn: true, approvedAt: true } });
      const firstLocked = unique.map((entry) => reconciliations.find((reconciliation) => reconciliation.paymentAccountId === entry.paymentAccountId && (reconciliation.checkedOn > asDate(entry.occurredOn) || (reconciliation.checkedOn.getTime() === asDate(entry.occurredOn).getTime() && reconciliation.approvedAt >= (entry.createdAt ? new Date(entry.createdAt) : now))))).find(Boolean);
      if (firstLocked) throw new Error(`This activity belongs to an approved reconciliation through ${dateOnly(firstLocked!.checkedOn)}. Add a current transaction or reconcile a later period instead of changing audited history.`);
    };
    // Dues may point at entries already in the ledger. A linked entry is checked to be yours, moving the right way and not
    // already spoken for; it only ever changes category (never amount, date or account), so balances and reconciliations hold.
    const linkableEntry = async (transactionId: string, wantedKind: string) => {
      const entry = await db.transaction.findFirst({ where: { id: transactionId, userId: id, deletedAt: null }, select: { id: true, kind: true, category: true, subcategory: true, amountMinor: true, occurredOn: true, note: true, clientRequestId: true } });
      if (!entry) throw new Error("That entry is no longer in your ledger. Reload and choose another.");
      if (entry.kind !== wantedKind) throw new Error(wantedKind === "income" ? "Choose money that came in." : "Choose money that went out.");
      if (entry.clientRequestId && /^(due-open|split):/.test(entry.clientRequestId)) throw new Error("That entry already belongs to a due.");
      if (await db.duePayment.findFirst({ where: { userId: id, transactionId: entry.id }, select: { id: true } })) throw new Error("That entry is already recorded as a repayment.");
      return entry;
    };
    /** Gives a linked entry back the category the link replaced, unless it has been recategorised since. */
    const restoreLinkedEntry = async (tx: Prisma.TransactionClient, transactionId: string | null, restore: { category: string | null; subcategory: string | null }) => {
      if (!transactionId || !restore.category) return;
      await tx.transaction.updateMany({ where: { id: transactionId, userId: id, category: LOAN_CATEGORY_ID }, data: { category: restore.category, subcategory: restore.subcategory } });
    };
    /** Settling with an entry already in the ledger: it must move the way the money settles and not be any due's loan already. */
    const settlementLink = async (due: { id: string; kind: string }, transactionId: string, amountMinor: number) => {
      const entry = await linkableEntry(transactionId, settlementLinkKind(due.kind as Parameters<typeof settlementLinkKind>[0]));
      if (await db.dueItem.findFirst({ where: { userId: id, linkedTransactionId: entry.id }, select: { id: true } })) throw new Error("That entry is already a loan's money changing hands.");
      if (amountMinor > entry.amountMinor) throw new Error("This is more than that entry's amount.");
      // A whole entry that repays a loan is a loan movement, not income or spending; part of one, or a paid bill, keeps its category.
      const restore = linkMakesLoan(due.kind, amountMinor, entry) ? { category: entry.category, subcategory: entry.subcategory } : null;
      return {
        entry,
        paymentData: { linked: true, linkedRestoreCategory: restore?.category ?? null, linkedRestoreSubcategory: restore?.subcategory ?? null },
        apply: async (tx: Prisma.TransactionClient) => { if (restore) await tx.transaction.updateMany({ where: { id: entry.id, userId: id }, data: { category: LOAN_CATEGORY_ID, subcategory: linkedLoanSubcategory(due.kind, "settlement") } }); },
      };
    };
    // What a repayment may be was worked out from the due as it was read. Touching the due first makes a simultaneous repayment
    // wait for this one, then find the due changed and record nothing.
    const claimDue = async (tx: Prisma.TransactionClient, due: { id: string; updatedAt: Date }) => {
      await tx.dueItem.update({ where: { id: due.id, status: "open", updatedAt: due.updatedAt }, data: { updatedAt: new Date() } });
    };
    const validateImportRequest = async (payload: ParsedTransactionImport) => {
      const values = payload.transactions;
      await assertAccountDatesAreOpen(values.map((value) => ({ paymentAccountId: value.paymentAccountId, occurredOn: value.occurredOn })));
      const accountIds = [...new Set(values.flatMap((value) => value.paymentAccountId ? [value.paymentAccountId] : []))];
      if (accountIds.length) {
        const ownedAccounts = await db.paymentAccount.count({ where: { userId: id, id: { in: accountIds } } });
        if (ownedAccounts !== accountIds.length) throw new Error("One or more online payment accounts are invalid.");
      }
      const existingCategories = await db.customCategory.findMany({ where: { userId: id }, select: { id: true } });
      const allowedCategoryIds = new Set([...CATEGORIES.map((category) => category.id), ...existingCategories.map((category) => category.id)]);
      for (const category of payload.newCategories) {
        if (CATEGORIES.some((existing) => existing.id.toLowerCase() === category.name.toLowerCase() || existing.label.toLowerCase() === category.name.toLowerCase())) throw new Error(`${category.name} is already a built-in category.`);
      }
      return allowedCategoryIds;
    };
    /** `finish` runs in the same database transaction as the rows, so both are saved or neither is. */
    const writeImportBatch = async (payload: ParsedTransactionImport, importJobId: string | null = null, finish?: (transaction: Prisma.TransactionClient, created: { createdCategoryIds: string[]; createdSubcategoryIds: string[] }) => Promise<void>) => {
      const values = payload.transactions;
      const allowedCategoryIds = await validateImportRequest(payload);
      return db.$transaction(async (transaction) => {
        const importedCategoryIds = new Map<string, string>();
        const createdCategoryIds: string[] = [];
        if (payload.newCategories.length) {
          const categoryNames = payload.newCategories.map((category) => category.name);
          const existingBefore = await transaction.customCategory.findMany({ where: { userId: id, name: { in: categoryNames } }, select: { id: true, name: true } });
          const existingIds = new Set(existingBefore.map((category) => category.id));
          await transaction.customCategory.createMany({
            data: payload.newCategories.map((category) => ({ userId: id, name: category.name, kind: category.kind, color: importedCategoryColor(category.name), icon: category.icon })),
            skipDuplicates: true,
          });
          const savedCategories = await transaction.customCategory.findMany({ where: { userId: id, name: { in: categoryNames } }, select: { id: true, name: true } });
          const savedIdsByName = new Map(savedCategories.map((category) => [category.name, category.id]));
          for (const category of payload.newCategories) {
            const categoryId = savedIdsByName.get(category.name);
            if (!categoryId) throw new Error(`Could not create ${category.name}.`);
            importedCategoryIds.set(category.key, categoryId);
          }
          createdCategoryIds.push(...savedCategories.filter((category) => !existingIds.has(category.id)).map((category) => category.id));
        }
        const importedIds = new Set(importedCategoryIds.values());
        const subcategoriesToSave = new Map<string, { userId: string; categoryId: string; name: string; icon: CategoryIconName }>();
        for (const subcategory of payload.newSubcategories) {
          const categoryId = importedCategoryIds.get(subcategory.category) ?? subcategory.category;
          if (!allowedCategoryIds.has(categoryId) && !importedIds.has(categoryId)) throw new Error(`${subcategory.name} references an invalid category.`);
          if (SUBCATEGORIES[categoryId]?.options.some((name) => name.toLowerCase() === subcategory.name.toLowerCase())) continue;
          subcategoriesToSave.set(`${categoryId}:${subcategory.name.toLowerCase()}`, { userId: id, categoryId, name: subcategory.name, icon: subcategory.icon });
        }
        const createdSubcategoryIds: string[] = [];
        if (subcategoriesToSave.size) {
          const candidates = [...subcategoriesToSave.values()];
          const existingSubcategories = await transaction.customSubcategory.findMany({
            where: { userId: id, categoryId: { in: [...new Set(candidates.map((subcategory) => subcategory.categoryId))] } },
            select: { id: true, categoryId: true, name: true },
          });
          const existingKeys = new Set(existingSubcategories.map((subcategory) => `${subcategory.categoryId}:${subcategory.name.toLowerCase()}`));
          const missingSubcategories = candidates.filter((subcategory) => !existingKeys.has(`${subcategory.categoryId}:${subcategory.name.toLowerCase()}`));
          if (missingSubcategories.length) await transaction.customSubcategory.createMany({ data: missingSubcategories, skipDuplicates: true });
          const savedSubcategories = await transaction.customSubcategory.findMany({
            where: { userId: id, categoryId: { in: [...new Set(candidates.map((subcategory) => subcategory.categoryId))] }, name: { in: candidates.map((subcategory) => subcategory.name) } },
            select: { id: true, categoryId: true, name: true },
          });
          createdSubcategoryIds.push(...savedSubcategories.filter((subcategory) => !existingKeys.has(`${subcategory.categoryId}:${subcategory.name.toLowerCase()}`)).map((subcategory) => subcategory.id));
        }
        const mappedValues = values.map((value) => ({ ...value, category: importedCategoryIds.get(value.category) ?? value.category }));
        if (mappedValues.some((value) => !allowedCategoryIds.has(value.category) && !importedIds.has(value.category))) throw new Error("One or more transaction categories are invalid.");
        await transaction.transaction.createMany({ data: mappedValues.map(({ location, ...value }) => ({
          ...value,
          occurredOn: asDate(value.occurredOn),
          userId: id,
          importJobId,
          locationLabel: location?.label ?? null,
          locationAddress: location?.address ?? null,
          locationLatitude: location?.latitude ?? null,
          locationLongitude: location?.longitude ?? null,
          locationAccuracy: location?.accuracy ?? null,
          locationSource: location?.source ?? null,
          savedPlaceId: null,
        })) });
        const created = { createdCategoryIds, createdSubcategoryIds };
        await finish?.(transaction, created);
        return created;
      }, { timeout: 15_000 });
    };
    const rollbackImportJob = async (jobId: string, message: string) => {
      const failed = await db.$transaction(async (transaction) => {
        const job = await transaction.importJob.findFirstOrThrow({ where: { id: jobId, userId: id } });
        await transaction.transaction.deleteMany({ where: { userId: id, importJobId: jobId } });
        if (job.createdSubcategoryIds.length) {
          const createdSubcategories = await transaction.customSubcategory.findMany({ where: { userId: id, id: { in: job.createdSubcategoryIds } }, select: { id: true, categoryId: true, name: true } });
          if (createdSubcategories.length) {
            const usedSubcategories = await transaction.transaction.findMany({ where: { userId: id, OR: createdSubcategories.map((subcategory) => ({ category: subcategory.categoryId, subcategory: { equals: subcategory.name, mode: "insensitive" as const } })) }, select: { category: true, subcategory: true } });
            const usedKeys = new Set(usedSubcategories.map((subcategory) => `${subcategory.category}:${subcategory.subcategory?.toLowerCase()}`));
            const unusedIds = createdSubcategories.filter((subcategory) => !usedKeys.has(`${subcategory.categoryId}:${subcategory.name.toLowerCase()}`)).map((subcategory) => subcategory.id);
            if (unusedIds.length) await transaction.customSubcategory.deleteMany({ where: { userId: id, id: { in: unusedIds } } });
          }
        }
        if (job.createdCategoryIds.length) {
          const usedCategories = await transaction.transaction.findMany({ where: { userId: id, category: { in: job.createdCategoryIds } }, select: { category: true } });
          const usedBudgets = await transaction.budget.findMany({ where: { userId: id, category: { in: job.createdCategoryIds } }, select: { category: true } });
          const usedIds = new Set([...usedCategories, ...usedBudgets].map((category) => category.category));
          const unusedIds = job.createdCategoryIds.filter((categoryId) => !usedIds.has(categoryId));
          if (unusedIds.length) await transaction.customCategory.deleteMany({ where: { userId: id, id: { in: unusedIds } } });
        }
        return transaction.importJob.update({ where: { id: jobId }, data: { status: "failed", error: message, lockExpiresAt: null, completedAt: new Date() } });
      });
      return serializeImportJob(failed);
    };
    const processImportJob = async (jobId: string) => {
      const current = await db.importJob.findFirst({ where: { id: jobId, userId: id } });
      if (!current) throw new Error("Import job not found.");
      if (current.status === "completed" || current.status === "failed") return serializeImportJob(current);
      const now = new Date();
      const claimed = await db.importJob.updateMany({
        where: { id: jobId, userId: id, OR: [{ status: "queued" }, { status: "processing", lockExpiresAt: { lte: now } }] },
        data: { status: "processing", lockExpiresAt: new Date(now.getTime() + 30_000) },
      });
      const job = await db.importJob.findFirstOrThrow({ where: { id: jobId, userId: id } });
      if (!claimed.count) return serializeImportJob(job);
      try {
        const payload = transactionImportPayloadSchema.parse(job.payload) as ParsedTransactionImport;
        const batch = payload.transactions.slice(job.processedRows, job.processedRows + IMPORT_BATCH_SIZE);
        const processedRows = job.processedRows + batch.length;
        const complete = processedRows >= job.totalRows;
        let updated = job;
        // Only the request that moves the progress on keeps its rows, so a batch redone after a crash or a stall is never saved twice.
        const created = await writeImportBatch({ ...payload, transactions: batch }, job.id, async (transaction, { createdCategoryIds, createdSubcategoryIds }) => {
          updated = await transaction.importJob.update({ where: { id: job.id, status: "processing", processedRows: job.processedRows }, data: {
            status: complete ? "completed" : "queued",
            processedRows,
            createdCategoryIds: { set: [...job.createdCategoryIds, ...createdCategoryIds] },
            createdSubcategoryIds: { set: [...job.createdSubcategoryIds, ...createdSubcategoryIds] },
            lockExpiresAt: null,
            completedAt: complete ? new Date() : null,
          } });
        });
        if (complete) log(async () => ({ action: "transactions.imported", area: "data", entityId: job.id, title: `Imported ${job.totalRows.toLocaleString("en")} transaction${job.totalRows === 1 ? "" : "s"}`, meta: { count: job.totalRows, newCategories: job.createdCategoryIds.length + created.createdCategoryIds.length } }));
        return serializeImportJob(updated);
      } catch (error) {
        // Another request already did this batch: its rows stand and this one's were rolled back.
        if (isRecordGone(error)) return serializeImportJob(await db.importJob.findFirstOrThrow({ where: { id: jobId, userId: id } }));
        const message = error instanceof Error ? error.message : "The import could not be completed.";
        const failed = await rollbackImportJob(job.id, message);
        log(async () => ({ action: "transactions.import_failed", area: "data", entityId: job.id, title: "Import failed and was undone", subject: message, meta: { count: job.totalRows } }));
        return failed;
      }
    };
    switch (input.action) {
      case "saveTransaction": {
        const value = savedTransactionSchema.parse(input.payload);
        const { receipt, removeReceipt, location, clientRequestId, ...entry } = value;
        // A new entry retried after a lost response finds the row the first attempt saved, and logs nothing twice.
        const requestId = recordId ? null : clientRequestId ?? null;
        const alreadySaved = async () => Boolean(requestId && await db.transaction.findFirst({ where: { userId: id, clientRequestId: requestId }, select: { id: true } }));
        if (await alreadySaved()) break;
        await assertAccountDatesAreOpen([{ paymentAccountId: entry.paymentAccountId, occurredOn: entry.occurredOn }]);
        const previous = recordId ? await db.transaction.findFirstOrThrow({ where: { id: recordId, userId: id, deletedAt: null }, select: { paymentAccountId: true, occurredOn: true, createdAt: true, kind: true, category: true, amountMinor: true, note: true, subcategory: true, paymentMode: true, shared: true, locationLabel: true, groupId: true, receiptScanId: true, receipt: { select: { id: true } } } }) : null;
        if (previous) await assertAccountDatesAreOpen([{ paymentAccountId: previous.paymentAccountId, occurredOn: dateOnly(previous.occurredOn)!, createdAt: previous.createdAt.toISOString() }]);
        await assertCategoryFits(entry.kind, entry.category, previous);
        await assertHouseholdAccount(id, entry.paymentAccountId, entry.shared ?? false);
        await assertOwnGroup(entry.groupId);
        const savedPlaceId = location?.savedPlaceId ?? null;
        if (savedPlaceId) {
          const savedPlace = await db.savedPlace.findFirstOrThrow({ where: { id: savedPlaceId, userId: id } });
          await db.savedPlace.update({ where: { id: savedPlace.id }, data: { lastUsedAt: new Date() } });
        }
        const data = {
          ...entry,
          occurredOn: asDate(entry.occurredOn),
          locationLabel: location?.label ?? null,
          locationAddress: location?.address ?? null,
          locationLatitude: location?.latitude ?? null,
          locationLongitude: location?.longitude ?? null,
          locationAccuracy: location?.accuracy ?? null,
          locationSource: location?.source ?? null,
          savedPlaceId,
        };
        const storedReceipt = receipt ? await receiptData(receipt, id) : null;
        let savedTransactionId = recordId;
        const pathsToRemove = await db.$transaction(async (transaction) => {
          let transactionId = recordId;
          let detachedScanPath: string | null = null;
          if (recordId) {
            const existing = await transaction.transaction.findFirstOrThrow({ where: { id: recordId, userId: id, deletedAt: null }, select: { id: true, receiptScanId: true } });
            await transaction.transaction.update({ where: { id: existing.id }, data: { ...data, ...((removeReceipt || receipt) && existing.receiptScanId ? { receiptScanId: null } : {}) } });
            if ((removeReceipt || receipt) && existing.receiptScanId) {
              const remaining = await transaction.transaction.count({ where: { receiptScanId: existing.receiptScanId } });
              if (!remaining) {
                const scan = await transaction.receiptScan.findFirst({ where: { id: existing.receiptScanId, userId: id }, select: { storagePath: true } });
                await transaction.receiptScan.deleteMany({ where: { id: existing.receiptScanId, userId: id } });
                detachedScanPath = scan?.storagePath ?? null;
              }
            }
          } else transactionId = (await transaction.transaction.create({ data: { ...data, userId: id, clientRequestId: requestId } })).id;
          if (!transactionId) throw new Error("Could not identify the saved transaction.");
          savedTransactionId = transactionId;
          const oldReceipt = removeReceipt || receipt ? await transaction.receiptAttachment.findFirst({ where: { transactionId, userId: id }, select: { storagePath: true } }) : null;
          if (removeReceipt && !receipt) await transaction.receiptAttachment.deleteMany({ where: { transactionId, userId: id } });
          if (storedReceipt) await transaction.receiptAttachment.upsert({ where: { transactionId }, update: storedReceipt, create: { ...storedReceipt, userId: id, transactionId } });
          return [oldReceipt?.storagePath && oldReceipt.storagePath !== receipt?.storagePath ? oldReceipt.storagePath : null, detachedScanPath];
        }).catch(async (error: unknown) => {
          // Two attempts of the same save raced and the other one committed it.
          if (isDuplicateRequest(error) && await alreadySaved()) return null;
          throw error;
        });
        if (!pathsToRemove) break;
        // The save has committed: a storage hiccup removing a replaced file must not report it as failed.
        try { await removeStoredReceipts(pathsToRemove); }
        catch (error) { console.warn("Saved the entry but could not remove a replaced receipt file.", error); }
        log(async (): Promise<ActivityDraft | null> => {
          const subject = await entryLabel(entry);
          if (!previous) return { action: "transaction.created", area: "transactions", entityId: savedTransactionId, title: `Added ${kindNoun(entry.kind)}`, subject, amountMinor: entry.amountMinor, meta: { kind: entry.kind, receipt: Boolean(receipt) } };
          const describe = async (item: { kind: string; category: string; amountMinor: number; occurredOn: Date; note: string; subcategory: string | null; paymentMode: string; paymentAccountId: string | null; shared: boolean; locationLabel: string | null; groupId: string | null }) => ({
            kind: item.kind === "income" ? "Income" : "Expense",
            category: await categoryLabel(item.category),
            amountMinor: item.amountMinor,
            occurredOn: item.occurredOn,
            note: item.note.trim(),
            subcategory: item.subcategory,
            payment: await paymentText(item.paymentMode, item.paymentAccountId),
            place: item.locationLabel,
            shared: item.shared,
            group: await groupName(item.groupId),
          });
          const hadReceipt = Boolean(previous.receipt || previous.receiptScanId);
          const changes: ActivityChange[] = diffFields(await describe(previous), await describe({ ...data, shared: data.shared ?? false, groupId: data.groupId === undefined ? previous.groupId : data.groupId }), [
            { key: "kind", label: "Type" }, { key: "category", label: "Category" }, { key: "amountMinor", label: "Amount", kind: "money" },
            { key: "occurredOn", label: "Date", kind: "date" }, { key: "note", label: "Note" }, { key: "subcategory", label: "Subcategory" },
            { key: "payment", label: "Paid with" }, { key: "place", label: "Place" }, { key: "shared", label: "Shared", kind: "flag" },
            { key: "group", label: "Group" },
          ]);
          if (receipt) changes.push({ field: "Receipt", from: hadReceipt ? "Attached" : null, to: hadReceipt ? "Replaced" : "Attached" });
          else if (removeReceipt && hadReceipt) changes.push({ field: "Receipt", from: "Attached", to: null });
          return changes.length ? { action: "transaction.edited", area: "transactions", entityId: recordId, title: "Edited a transaction", subject, amountMinor: entry.amountMinor, changes, meta: { kind: entry.kind } } : null;
        });
        break;
      }
      case "listImportJobs": {
        const jobs = await db.importJob.findMany({ where: { userId: id, status: { in: ["queued", "processing"] } }, orderBy: { createdAt: "asc" }, take: 10 });
        return NextResponse.json({ jobs: jobs.map(serializeImportJob) });
      }
      case "startImportJob": {
        const value = transactionImportSchema.parse(input.payload) as ParsedTransactionImport;
        if (!value.transactions.length) throw new Error("There are no valid rows to import.");
        await validateImportRequest(value);
        const job = await db.importJob.create({ data: { userId: id, totalRows: value.transactions.length, payload: value as unknown as Prisma.InputJsonValue } });
        return NextResponse.json({ job: serializeImportJob(job) });
      }
      case "processImportJob": {
        const { jobId } = z.object({ jobId: z.string().min(1) }).parse(input.payload);
        const job = await processImportJob(jobId);
        return NextResponse.json({ job, activity: await flushActivity() });
      }
      case "importTransactions": {
        const value = transactionImportSchema.parse(input.payload) as ParsedTransactionImport;
        if (!value.transactions.length) throw new Error("There are no valid rows to import.");
        const created = await writeImportBatch(value);
        const count = value.transactions.length;
        log(async () => ({ action: "transactions.imported", area: "data", title: `Imported ${count.toLocaleString("en")} transaction${count === 1 ? "" : "s"}`, meta: { count, newCategories: created.createdCategoryIds.length } }));
        break;
      }
      case "saveReceiptSplit": {
        const value = receiptSplitSchema.parse(input.payload);
        await assertAccountDatesAreOpen(value.transactions.map((transaction) => ({ paymentAccountId: transaction.paymentAccountId, occurredOn: transaction.occurredOn })));
        const splitTotal = value.transactions.reduce((sum, transaction) => sum + transaction.amountMinor, 0);
        if (splitTotal !== value.totalMinor) throw new Error("Split amounts must equal the receipt total.");
        const customCategories = await db.customCategory.findMany({ where: { userId: id, kind: { in: ["expense", "both"] } }, select: { id: true } });
        const allowedCategories = new Set([...CATEGORIES.filter((category) => category.kind === "expense" || category.kind === "both").map((category) => category.id), ...customCategories.map((category) => category.id)]);
        if (value.transactions.some((transaction) => !allowedCategories.has(transaction.category))) throw new Error("One or more receipt categories are invalid.");
        const accountIds = [...new Set(value.transactions.flatMap((transaction) => transaction.paymentAccountId ? [transaction.paymentAccountId] : []))];
        if (accountIds.length) {
          const ownedAccounts = await db.paymentAccount.count({ where: { userId: id, id: { in: accountIds } } });
          if (ownedAccounts !== accountIds.length) throw new Error("One or more online payment accounts are invalid.");
        }
        await receiptData(value.receipt, id);
        let splitCreated = true;
        try {
          await db.$transaction(async (transaction) => {
            const scan = await transaction.receiptScan.create({ data: {
              userId: id,
              name: value.receipt.name,
              mimeType: value.receipt.mimeType,
              size: value.receipt.size,
              storagePath: value.receipt.storagePath,
            } });
            await transaction.transaction.createMany({ data: value.transactions.map(({ location, ...entry }) => ({
              ...entry,
              occurredOn: asDate(entry.occurredOn),
              userId: id,
              receiptScanId: scan.id,
              locationLabel: location?.label ?? null,
              locationAddress: location?.address ?? null,
              locationLatitude: location?.latitude ?? null,
              locationLongitude: location?.longitude ?? null,
              locationAccuracy: location?.accuracy ?? null,
              locationSource: location?.source ?? null,
              savedPlaceId: null,
            })) });
          });
        } catch (error) {
          const alreadySaved = typeof error === "object" && error !== null && "code" in error && error.code === "P2002"
            && await db.receiptScan.count({ where: { userId: id, storagePath: value.receipt.storagePath } });
          if (!alreadySaved) throw error;
          splitCreated = false;
        }
        const count = value.transactions.length;
        if (splitCreated) log(async () => ({ action: "transactions.receipt_split", area: "transactions", title: count === 1 ? "Added an expense from a receipt" : `Added ${count} expenses from a receipt`, subject: value.receipt.name, amountMinor: value.totalMinor, meta: { count } }));
        break;
      }
      case "deleteTransaction": {
        if (!recordId) throw new Error("Missing transaction id.");
        const existing = await db.transaction.findFirstOrThrow({ where: { id: recordId, userId: id, deletedAt: null }, select: { paymentAccountId: true, occurredOn: true, createdAt: true, kind: true, category: true, note: true, amountMinor: true } });
        await assertAccountDatesAreOpen([{ paymentAccountId: existing.paymentAccountId, occurredOn: dateOnly(existing.occurredOn)!, createdAt: existing.createdAt.toISOString() }]);
        await db.transaction.update({ where: { id: recordId }, data: { deletedAt: new Date() } });
        log(async () => ({ action: "transaction.deleted", area: "transactions", entityId: recordId, title: `Deleted ${kindNoun(existing.kind)}`, subject: await entryLabel(existing), amountMinor: existing.amountMinor, meta: { kind: existing.kind } }));
        break;
      }
      case "updateTransactions": {
        const { ids, changes } = bulkTransactionEditSchema.parse(input.payload);
        const existing = await db.transaction.findMany({ where: { id: { in: ids }, userId: id, deletedAt: null }, select: { id: true, kind: true, category: true, subcategory: true, occurredOn: true, createdAt: true, paymentMode: true, paymentAccountId: true, shared: true } });
        if (existing.length !== ids.length) throw new Error("Some of these transactions were changed or removed elsewhere. Reload and try again.");
        if (changes.category) await assertCategoryFits(changes.category.kind, changes.category.category);
        const payment = changes.payment ? { paymentMode: changes.payment.paymentMode, paymentAccountId: changes.payment.paymentMode === "online" ? changes.payment.paymentAccountId : null } : null;
        // A shared entry may only use an account the household shares, so each sharing state is checked once.
        if (payment?.paymentAccountId) for (const shared of new Set(existing.map((entry) => entry.shared))) await assertHouseholdAccount(id, payment.paymentAccountId, shared);
        const data = {
          ...(changes.category ? { kind: changes.category.kind, category: changes.category.category, subcategory: changes.category.subcategory || null } : {}),
          ...(changes.occurredOn ? { occurredOn: asDate(changes.occurredOn) } : {}),
          ...(payment ?? {}),
        };
        const nextOf = (entry: typeof existing[number]) => ({ kind: data.kind ?? entry.kind, category: data.category ?? entry.category, subcategory: changes.category ? data.subcategory ?? null : entry.subcategory, occurredOn: changes.occurredOn ?? dateOnly(entry.occurredOn)!, paymentMode: payment ? payment.paymentMode : entry.paymentMode, paymentAccountId: payment ? payment.paymentAccountId : entry.paymentAccountId });
        // Only entries that actually change are written and logged, so a retry after a lost answer records nothing twice.
        const changing = existing.filter((entry) => {
          const next = nextOf(entry);
          return next.kind !== entry.kind || next.category !== entry.category || next.subcategory !== entry.subcategory || next.occurredOn !== dateOnly(entry.occurredOn) || next.paymentMode !== entry.paymentMode || next.paymentAccountId !== entry.paymentAccountId;
        });
        if (!changing.length) break;
        // Neither the entries as they stand nor as they will be may sit inside an approved reconciliation.
        await assertAccountDatesAreOpen(changing.map((entry) => ({ paymentAccountId: entry.paymentAccountId, occurredOn: dateOnly(entry.occurredOn)!, createdAt: entry.createdAt.toISOString() })));
        await assertAccountDatesAreOpen(changing.map((entry) => ({ paymentAccountId: nextOf(entry).paymentAccountId, occurredOn: nextOf(entry).occurredOn, createdAt: entry.createdAt.toISOString() })));
        const changingIds = changing.map((entry) => entry.id);
        await db.$transaction(async (transaction) => {
          const updated = await transaction.transaction.updateMany({ where: { id: { in: changingIds }, userId: id, deletedAt: null }, data });
          // Rolls the whole edit back if an entry was removed between the check and the write.
          if (updated.count !== changingIds.length) throw new Error("Some of these transactions were changed or removed elsewhere. Reload and try again.");
        });
        log(async () => {
          // "Various" when the selected entries did not already share one value.
          const before = async <T>(values: T[], describe: (value: T) => Promise<string | null> | string | null) => {
            const shown = [...new Set(await Promise.all(values.map(describe)))];
            return shown.length === 1 ? shown[0] : "Various";
          };
          const changesLog: ActivityChange[] = [];
          if (changes.category) {
            changesLog.push({ field: "Category", from: await before(changing, (entry) => categoryLabel(entry.category)), to: await categoryLabel(changes.category.category) });
            if (changing.some((entry) => entry.kind !== changes.category!.kind)) changesLog.push({ field: "Type", from: await before(changing, (entry) => entry.kind === "income" ? "Income" : "Expense"), to: changes.category.kind === "income" ? "Income" : "Expense" });
            if (changes.category.subcategory || changing.some((entry) => entry.subcategory)) changesLog.push({ field: "Subcategory", from: await before(changing, (entry) => entry.subcategory), to: changes.category.subcategory || null });
          }
          if (changes.occurredOn) {
            const dates = [...new Set(changing.map((entry) => dateOnly(entry.occurredOn)!))];
            changesLog.push({ field: "Date", from: dates.length === 1 ? { date: dates[0] } : "Various", to: { date: changes.occurredOn } });
          }
          if (payment) changesLog.push({ field: "Paid with", from: await before(changing, (entry) => paymentText(entry.paymentMode, entry.paymentAccountId)), to: await paymentText(payment.paymentMode, payment.paymentAccountId) });
          const count = changing.length;
          return { action: "transactions.bulk_edited", area: "transactions", title: `Edited ${count.toLocaleString("en")} transaction${count === 1 ? "" : "s"}`, changes: changesLog, meta: { count } };
        });
        break;
      }
      case "restoreTransaction": {
        if (!recordId) throw new Error("Missing transaction id.");
        const existing = await db.transaction.findFirstOrThrow({ where: { id: recordId, userId: id, deletedAt: { not: null } }, select: { paymentAccountId: true, occurredOn: true, createdAt: true, deletedAt: true, kind: true, category: true, note: true, amountMinor: true } });
        if (!existing.deletedAt || Date.now() - existing.deletedAt.getTime() > TRANSACTION_UNDO_WINDOW_MS) throw new Error("The Undo window for this transaction has expired.");
        await assertAccountDatesAreOpen([{ paymentAccountId: existing.paymentAccountId, occurredOn: dateOnly(existing.occurredOn)!, createdAt: existing.createdAt.toISOString() }]);
        await db.transaction.update({ where: { id: recordId }, data: { deletedAt: null } });
        log(async () => ({ action: "transaction.restored", area: "transactions", entityId: recordId, title: `Restored ${kindNoun(existing.kind)}`, subject: await entryLabel(existing), amountMinor: existing.amountMinor, meta: { kind: existing.kind } }));
        break;
      }
      case "saveTransactionGroup": {
        const value = transactionGroupSchema.parse(input.payload);
        const data = { name: value.name, icon: value.icon, startOn: value.startOn ? asDate(value.startOn) : null, endOn: value.endOn ? asDate(value.endOn) : null, note: value.note };
        if (recordId) {
          const before = await db.transactionGroup.findFirstOrThrow({ where: { id: recordId, userId: id }, select: { name: true, icon: true, startOn: true, endOn: true, note: true } });
          await db.transactionGroup.updateMany({ where: { id: recordId, userId: id }, data });
          const changes = diffFields({ ...before, icon: groupIconLabel(before.icon) }, { ...data, icon: groupIconLabel(data.icon) }, [{ key: "name", label: "Name" }, { key: "icon", label: "Icon" }, { key: "startOn", label: "Starts", kind: "date" }, { key: "endOn", label: "Ends", kind: "date" }, { key: "note", label: "Note" }]);
          if (changes.length) log(async () => ({ action: "group.edited", area: "transactions", entityId: recordId, title: "Edited a group", subject: value.name, changes }));
        } else {
          const group = await db.transactionGroup.create({ data: { ...data, userId: id } });
          log(async () => ({ action: "group.created", area: "transactions", entityId: group.id, title: "Created a group", subject: value.name }));
        }
        break;
      }
      case "deleteTransactionGroup": {
        if (!recordId) throw new Error("Missing group id.");
        const group = await db.transactionGroup.findFirst({ where: { id: recordId, userId: id }, select: { name: true, _count: { select: { transactions: true } } } });
        // Its transactions stay in the ledger; the foreign key only clears their group.
        const removed = await db.transactionGroup.deleteMany({ where: { id: recordId, userId: id } });
        if (removed.count) log(async () => ({ action: "group.deleted", area: "transactions", entityId: recordId, title: "Removed a group", subject: group?.name, meta: { count: group?._count.transactions ?? 0 } }));
        break;
      }
      case "setTransactionGroup": {
        const { groupId, ids } = transactionGroupAssignSchema.parse(input.payload);
        await assertOwnGroup(groupId);
        // Grouping changes no amount, date or account, so reconciled entries can be grouped too.
        const existing = await db.transaction.findMany({ where: { id: { in: ids }, userId: id, deletedAt: null }, select: { id: true, groupId: true } });
        if (existing.length !== ids.length) throw new Error("Some of these transactions were changed or removed elsewhere. Reload and try again.");
        // Only entries that actually move are written and logged, so a retry after a lost answer records nothing twice.
        const moving = existing.filter((entry) => entry.groupId !== groupId);
        if (!moving.length) break;
        const movingIds = moving.map((entry) => entry.id);
        await db.$transaction(async (transaction) => {
          const updated = await transaction.transaction.updateMany({ where: { id: { in: movingIds }, userId: id, deletedAt: null }, data: { groupId } });
          if (updated.count !== movingIds.length) throw new Error("Some of these transactions were changed or removed elsewhere. Reload and try again.");
        });
        log(async () => {
          const count = moving.length;
          const noun = `${count.toLocaleString("en")} transaction${count === 1 ? "" : "s"}`;
          const fromNames = [...new Set(await Promise.all(moving.map((entry) => groupName(entry.groupId))))];
          const from = fromNames.length === 1 ? fromNames[0] : "Various";
          if (!groupId) return { action: "transactions.ungrouped", area: "transactions", title: `Removed ${noun} from ${from === "Various" ? "their groups" : from}`, meta: { count } };
          const to = await groupName(groupId);
          return { action: "transactions.grouped", area: "transactions", entityId: groupId, title: `Added ${noun} to ${to}`, changes: from ? [{ field: "Group", from, to }] : [], meta: { count } };
        });
        break;
      }
      case "saveSavedPlace": {
        const value = savedPlaceSchema.parse(input.payload);
        if (recordId) {
          const before = await db.savedPlace.findFirstOrThrow({ where: { id: recordId, userId: id }, select: { name: true, icon: true, address: true, latitude: true, longitude: true } });
          await db.savedPlace.updateMany({ where: { id: recordId, userId: id }, data: value });
          const changes = diffFields({ ...before, pin: `${before.latitude},${before.longitude}` }, { ...value, pin: `${value.latitude},${value.longitude}` }, [{ key: "name", label: "Name" }, { key: "icon", label: "Icon" }, { key: "address", label: "Address" }]);
          if (before.latitude !== value.latitude || before.longitude !== value.longitude) changes.push({ field: "Map pin", from: "Previous spot", to: "Moved" });
          if (changes.length) log(async () => ({ action: "place.edited", area: "categories", entityId: recordId, title: "Edited a saved place", subject: value.name, changes }));
        } else {
          const place = await db.savedPlace.create({ data: { ...value, userId: id } });
          log(async () => ({ action: "place.created", area: "categories", entityId: place.id, title: "Saved a place", subject: value.name }));
        }
        break;
      }
      case "deleteSavedPlace": {
        if (!recordId) throw new Error("Missing saved place id.");
        const place = await db.savedPlace.findFirst({ where: { id: recordId, userId: id }, select: { name: true } });
        const removed = await db.savedPlace.deleteMany({ where: { id: recordId, userId: id } });
        if (removed.count) log(async () => ({ action: "place.deleted", area: "categories", entityId: recordId, title: "Removed a saved place", subject: place?.name }));
        break;
      }
      case "saveBudget": {
        const value = budgetSchema.parse(input.payload);
        await assertBudgetCategories(db, id, [value.category], "Choose a spending category for this budget.");
        const budgetText = async (category: string) => category === ALL_SPENDING_CATEGORY ? ALL_SPENDING_LABEL : categoryLabel(category);
        const data = { monthKey: value.monthKey, scope: budgetScopeOf(value.monthKey), category: value.category, amountMinor: value.amountMinor, ...(value.shared === undefined ? {} : { shared: value.shared }) };
        const before = recordId
          ? await db.budget.findFirst({ where: { id: recordId, userId: id }, select: { id: true, monthKey: true, category: true, amountMinor: true, shared: true } })
          : await db.budget.findUnique({ where: { userId_monthKey_category: { userId: id, monthKey: value.monthKey, category: value.category } }, select: { id: true, monthKey: true, category: true, amountMinor: true, shared: true } });
        if (recordId && !before) throw new Error("That budget is not yours to change.");
        let budgetId = before?.id ?? null;
        try {
          if (recordId) await db.budget.updateMany({ where: { id: recordId, userId: id }, data });
          else budgetId = (await db.budget.upsert({ where: { userId_monthKey_category: { userId: id, monthKey: value.monthKey, category: value.category } }, update: data, create: { ...data, userId: id } })).id;
        } catch (error) {
          if (typeof error === "object" && error !== null && "code" in error && error.code === "P2002") throw new Error("That category already has a budget for this period. Edit that one instead.");
          throw error;
        }
        log(async (): Promise<ActivityDraft | null> => {
          const subject = `${await budgetText(value.category)} · ${budgetPeriodText(value.monthKey)}`;
          if (!before) return { action: "budget.created", area: "planning", entityId: budgetId, title: "Set a budget", subject, amountMinor: value.amountMinor };
          const after = { ...before, ...data, shared: data.shared ?? before.shared };
          const changes = diffFields({ ...before, category: await budgetText(before.category), monthKey: budgetPeriodText(before.monthKey) }, { ...after, category: await budgetText(after.category), monthKey: budgetPeriodText(after.monthKey) }, [
            { key: "category", label: "Category" }, { key: "monthKey", label: "Period" }, { key: "amountMinor", label: "Limit", kind: "money" }, { key: "shared", label: "Shared", kind: "flag" },
          ]);
          return changes.length ? { action: "budget.edited", area: "planning", entityId: budgetId, title: "Changed a budget", subject, amountMinor: value.amountMinor, changes } : null;
        });
        break;
      }
      case "saveBudgets": {
        // Several budgets for one period in a single transaction and one log entry: carrying
        // last month forward, or accepting Smart budgets. Re-sending the same batch is harmless.
        const value = budgetBatchSchema.parse(input.payload);
        const categories = value.budgets.map((budget) => budget.category);
        await assertBudgetCategories(db, id, categories, "One or more budget categories are invalid.");
        let outcome = { created: 0, updated: 0 };
        try {
          outcome = await db.$transaction(async (transaction) => {
            const existing = new Map((await transaction.budget.findMany({ where: { userId: id, monthKey: value.monthKey, category: { in: categories } }, select: { category: true, amountMinor: true, shared: true } })).map((budget) => [budget.category, budget]));
            const counts = { created: 0, updated: 0 };
            for (const budget of value.budgets) {
              const before = existing.get(budget.category);
              const data = { monthKey: value.monthKey, scope: budgetScopeOf(value.monthKey), category: budget.category, amountMinor: budget.amountMinor, ...(budget.shared === undefined ? {} : { shared: budget.shared }) };
              if (!before) counts.created += 1;
              else if (before.amountMinor !== budget.amountMinor || (budget.shared !== undefined && budget.shared !== before.shared)) counts.updated += 1;
              await transaction.budget.upsert({ where: { userId_monthKey_category: { userId: id, monthKey: value.monthKey, category: budget.category } }, update: data, create: { ...data, userId: id } });
            }
            return counts;
          }, { timeout: 15_000 });
        } catch (error) {
          // A duplicate request racing this one created the same rows first; the batch is already saved.
          const alreadySaved = typeof error === "object" && error !== null && "code" in error && error.code === "P2002"
            && await db.budget.count({ where: { userId: id, monthKey: value.monthKey, category: { in: categories } } }) === categories.length;
          if (!alreadySaved) throw error;
        }
        const changed = outcome.created + outcome.updated;
        const totalMinor = value.budgets.reduce((sum, budget) => sum + budget.amountMinor, 0);
        if (changed) log(async () => ({ action: "budgets.saved", area: "planning", title: changed === 1 ? "Set 1 budget" : `Set ${changed} budgets`, subject: budgetPeriodText(value.monthKey), amountMinor: totalMinor, meta: { count: value.budgets.length, created: outcome.created, updated: outcome.updated } }));
        break;
      }
      case "deleteBudget": {
        if (!recordId) throw new Error("Missing budget id.");
        const budget = await db.budget.findFirst({ where: { id: recordId, userId: id }, select: { category: true, monthKey: true, amountMinor: true } });
        const removed = await db.budget.deleteMany({ where: { id: recordId, userId: id } });
        if (removed.count && budget) log(async () => ({ action: "budget.deleted", area: "planning", entityId: recordId, title: "Removed a budget", subject: `${budget.category === ALL_SPENDING_CATEGORY ? ALL_SPENDING_LABEL : await categoryLabel(budget.category)} · ${budgetPeriodText(budget.monthKey)}`, amountMinor: budget.amountMinor }));
        break;
      }
      case "saveRecurring": {
        const value = recurringSchema.parse(input.payload);
        if (value.paymentAccountId) await db.paymentAccount.findFirstOrThrow({ where: { id: value.paymentAccountId, userId: id } });
        const schedule = { recurrenceUnit: value.recurrenceUnit, recurrenceInterval: value.recurrenceInterval, anchorDate: value.startOn };
        const existing = recordId ? await db.recurringEntry.findFirstOrThrow({ where: { id: recordId, userId: id } }) : null;
        await assertCategoryFits(value.kind, value.category, existing);
        const scheduleUnchanged = existing
          && existing.recurrenceUnit === value.recurrenceUnit
          && existing.recurrenceInterval === value.recurrenceInterval
          && dateOnly(existing.anchorDate) === value.startOn;
        const recurringToday = dateOnlyInTimeZone("Asia/Kathmandu");
        // Resuming drops what was missed while paused, except the latest occurrence already due.
        const resuming = Boolean(existing && !existing.active && value.active === true);
        const nextDueOn = scheduleUnchanged
          ? resuming ? latestDueOccurrence(schedule, dateOnly(existing.nextDueOn)!, recurringToday) : dateOnly(existing.nextDueOn)!
          : firstRecurringOccurrence(schedule, recurringToday);
        const active = value.active ?? existing?.active ?? true;
        const data = {
          kind: value.kind,
          category: value.category,
          amountMinor: value.amountMinor,
          paymentAccountId: value.paymentAccountId ?? null,
          note: value.note,
          tags: value.tags,
          recurrenceUnit: value.recurrenceUnit,
          recurrenceInterval: value.recurrenceInterval,
          anchorDate: asDate(value.startOn),
          dayOfMonth: value.recurrenceUnit === "day" || value.recurrenceUnit === "week" ? null : Number(value.startOn.slice(8, 10)),
          nextDueOn: asDate(nextDueOn),
          active,
        };
        if (recordId && existing) {
          await db.recurringEntry.updateMany({ where: { id: recordId, userId: id }, data });
          log(async (): Promise<ActivityDraft | null> => {
            const describe = async (item: { kind: string; category: string; amountMinor: number; note: string; paymentAccountId: string | null; recurrenceUnit: string; recurrenceInterval: number; anchorDate: Date; active: boolean }) => ({
              kind: item.kind === "income" ? "Income" : "Expense",
              category: await categoryLabel(item.category),
              amountMinor: item.amountMinor,
              note: item.note.trim(),
              account: await accountName(item.paymentAccountId) ?? "Cash",
              schedule: recurrenceLabel({ recurrenceUnit: item.recurrenceUnit as RecurrenceUnit, recurrenceInterval: item.recurrenceInterval }),
              startsOn: item.anchorDate,
              status: item.active ? "Active" : "Paused",
          });
          const changes = diffFields(await describe(existing), await describe(data), [
            { key: "kind", label: "Type" }, { key: "category", label: "Category" }, { key: "amountMinor", label: "Amount", kind: "money" }, { key: "note", label: "Note" },
            { key: "account", label: "Paid with" }, { key: "schedule", label: "Repeats" }, { key: "startsOn", label: "Starts", kind: "date" }, { key: "status", label: "Status" },
          ]);
          if (changes.length === 1 && changes[0].field === "Status") return { action: active ? "recurring.resumed" : "recurring.paused", area: "planning", entityId: recordId, title: active ? "Resumed a recurring entry" : "Paused a recurring entry", subject: await entryLabel(value), amountMinor: value.amountMinor, meta: { kind: value.kind, nextDueOn } };
          return changes.length ? { action: "recurring.edited", area: "planning", entityId: recordId, title: "Edited a recurring entry", subject: await entryLabel(value), amountMinor: value.amountMinor, changes } : null;
          });
        } else {
          const created = await db.recurringEntry.create({ data: { ...data, userId: id } });
          log(async () => ({ action: "recurring.created", area: "planning", entityId: created.id, title: "Added a recurring entry", subject: await entryLabel(value), amountMinor: value.amountMinor, meta: { kind: value.kind, repeats: recurrenceLabel(value) } }));
        }
        break;
      }
      case "deleteRecurring": {
        if (!recordId) throw new Error("Missing recurring entry id.");
        const recurring = await db.recurringEntry.findFirst({ where: { id: recordId, userId: id }, select: { note: true, category: true, amountMinor: true } });
        const removed = await db.recurringEntry.deleteMany({ where: { id: recordId, userId: id } });
        if (removed.count && recurring) log(async () => ({ action: "recurring.deleted", area: "planning", entityId: recordId, title: "Removed a recurring entry", subject: await entryLabel(recurring), amountMinor: recurring.amountMinor }));
        break;
      }
      case "confirmRecurring": {
        if (!recordId) throw new Error("Missing recurring entry id.");
        const overrides = recurringConfirmSchema.parse(input.payload ?? {});
        const confirmed = await db.$transaction(async (transaction) => {
          const recurring = await transaction.recurringEntry.findFirstOrThrow({ where: { id: recordId, userId: id } });
          const scheduledOn = dateOnly(recurring.nextDueOn)!;
          if (!recurring.active) throw new Error("This recurring entry is paused.");
          if (overrides.dueOn && overrides.dueOn !== scheduledOn) throw new Error("This occurrence was already recorded or skipped.");
          if (scheduledOn > dateOnlyInTimeZone("Asia/Kathmandu")) throw new Error("This recurring entry is not due yet.");
          // A schedule linked to Cash in hand records as cash, which that account collects on its own (as RecurringConfirmSheet does).
          const linked = !overrides.paymentMode && recurring.paymentAccountId ? await transaction.paymentAccount.findFirstOrThrow({ where: { id: recurring.paymentAccountId, userId: id } }) : null;
          const linkedOnline = Boolean(linked && linked.type !== "cash");
          const paymentMode = overrides.paymentMode ?? (linkedOnline ? "online" : "cash");
          const paymentAccountId = overrides.paymentMode ? overrides.paymentAccountId ?? null : linkedOnline ? recurring.paymentAccountId : null;
          const occurredOn = overrides.occurredOn ?? scheduledOn;
          const amountMinor = overrides.amountMinor ?? recurring.amountMinor;
          if (overrides.paymentMode && paymentAccountId) await transaction.paymentAccount.findFirstOrThrow({ where: { id: paymentAccountId, userId: id } });
          await assertAccountDatesAreOpen([{ paymentAccountId, occurredOn }]);
          const nextDueOn = nextRecurringOccurrence({
            recurrenceUnit: recurring.recurrenceUnit as RecurrenceUnit,
            recurrenceInterval: recurring.recurrenceInterval,
            anchorDate: dateOnly(recurring.anchorDate)!,
          }, scheduledOn);
          const updated = await transaction.recurringEntry.updateMany({
            where: { id: recurring.id, userId: id, nextDueOn: recurring.nextDueOn },
            data: { nextDueOn: asDate(nextDueOn) },
          });
          if (!updated.count) throw new Error("This recurring entry was already confirmed.");
          const created = await transaction.transaction.create({ data: { userId: id, kind: recurring.kind, category: recurring.category, amountMinor, occurredOn: asDate(occurredOn), note: recurring.note, paymentMode, paymentAccountId } });
          return { recurring, amountMinor, scheduledOn, nextDueOn, transactionId: created?.id ?? null };
        });
        // previousDueOn and recurringId let the toast's Undo put the schedule back exactly.
        log(async () => ({ action: "recurring.recorded", area: "transactions", entityId: confirmed.transactionId, title: `Recorded scheduled ${confirmed.recurring.kind === "income" ? "income" : "expense"}`, subject: await entryLabel(confirmed.recurring), amountMinor: confirmed.amountMinor, meta: { kind: confirmed.recurring.kind, recurringId: confirmed.recurring.id, previousDueOn: confirmed.scheduledOn, nextDueOn: confirmed.nextDueOn } }));
        break;
      }
      case "skipRecurring": {
        if (!recordId) throw new Error("Missing recurring entry id.");
        const { dueOn } = z.object({ dueOn: z.string().date() }).parse(input.payload);
        const recurring = await db.recurringEntry.findFirstOrThrow({ where: { id: recordId, userId: id } });
        const scheduledOn = dateOnly(recurring.nextDueOn)!;
        if (!recurring.active) throw new Error("This recurring entry is paused.");
        if (scheduledOn !== dueOn) throw new Error("This occurrence was already recorded or skipped.");
        const nextDueOn = nextRecurringOccurrence({ recurrenceUnit: recurring.recurrenceUnit as RecurrenceUnit, recurrenceInterval: recurring.recurrenceInterval, anchorDate: dateOnly(recurring.anchorDate)! }, scheduledOn);
        const skipped = await db.recurringEntry.updateMany({ where: { id: recurring.id, userId: id, nextDueOn: recurring.nextDueOn }, data: { nextDueOn: asDate(nextDueOn) } });
        if (!skipped.count) throw new Error("This occurrence was already recorded or skipped.");
        log(async () => ({ action: "recurring.skipped", area: "planning", entityId: recurring.id, title: `Skipped a scheduled ${recurring.kind === "income" ? "income" : "expense"}`, subject: await entryLabel(recurring), amountMinor: recurring.amountMinor, meta: { kind: recurring.kind, previousDueOn: scheduledOn, nextDueOn } }));
        break;
      }
      case "undoRecurring": {
        // Reverses one record or skip: the schedule steps back exactly one occurrence and a recorded transaction is soft-deleted.
        if (!recordId) throw new Error("Missing recurring entry id.");
        const value = recurringUndoSchema.parse(input.payload);
        const recurring = await db.recurringEntry.findFirstOrThrow({ where: { id: recordId, userId: id } });
        const schedule = { recurrenceUnit: recurring.recurrenceUnit as RecurrenceUnit, recurrenceInterval: recurring.recurrenceInterval, anchorDate: dateOnly(recurring.anchorDate)! };
        if (nextRecurringOccurrence(schedule, value.previousDueOn) !== dateOnly(recurring.nextDueOn)) throw new Error(RECURRING_MOVED_ON);
        const recorded = value.transactionId ? await db.transaction.findFirst({ where: { id: value.transactionId, userId: id, deletedAt: null }, select: { id: true, kind: true, category: true, amountMinor: true, paymentAccountId: true, occurredOn: true, createdAt: true } }) : null;
        if (value.transactionId && (!recorded || recorded.kind !== recurring.kind || recorded.category !== recurring.category)) throw new Error("The recorded entry was already changed or removed.");
        if (recorded) await assertAccountDatesAreOpen([{ paymentAccountId: recorded.paymentAccountId, occurredOn: dateOnly(recorded.occurredOn)!, createdAt: recorded.createdAt.toISOString() }]);
        await db.$transaction(async (transaction) => {
          const rewound = await transaction.recurringEntry.updateMany({ where: { id: recurring.id, userId: id, nextDueOn: recurring.nextDueOn }, data: { nextDueOn: asDate(value.previousDueOn) } });
          if (!rewound.count) throw new Error(RECURRING_MOVED_ON);
          if (!recorded) return;
          const removed = await transaction.transaction.updateMany({ where: { id: recorded.id, userId: id, deletedAt: null }, data: { deletedAt: new Date() } });
          if (!removed.count) throw new Error("The recorded entry was already changed or removed.");
        });
        const noun = recurring.kind === "income" ? "income" : "expense";
        log(async (): Promise<ActivityDraft> => recorded
          ? { action: "recurring.unrecorded", area: "transactions", entityId: recorded.id, title: `Took back a scheduled ${noun}`, subject: await entryLabel(recurring), amountMinor: recorded.amountMinor, meta: { kind: recurring.kind, recurringId: recurring.id, nextDueOn: value.previousDueOn } }
          : { action: "recurring.unskipped", area: "planning", entityId: recurring.id, title: `Brought back a skipped ${noun}`, subject: await entryLabel(recurring), amountMinor: recurring.amountMinor, meta: { kind: recurring.kind, nextDueOn: value.previousDueOn } });
        break;
      }
      case "saveGoal": {
        const value = goalSchema.parse(input.payload);
        const data = { ...value, savedMinor: Math.min(value.savedMinor, value.targetMinor), targetDate: value.targetDate ? asDate(value.targetDate) : null };
        if (recordId) {
          const details = { name: data.name, targetMinor: data.targetMinor, targetDate: data.targetDate };
          const before = await db.savingsGoal.findFirstOrThrow({ where: { id: recordId, userId: id }, select: { name: true, targetMinor: true, targetDate: true } });
          await db.savingsGoal.updateMany({ where: { id: recordId, userId: id }, data: details });
          const changes = diffFields(before, details, [{ key: "name", label: "Name" }, { key: "targetMinor", label: "Target", kind: "money" }, { key: "targetDate", label: "Target date", kind: "date" }]);
          if (changes.length) log(async () => ({ action: "goal.edited", area: "planning", entityId: recordId, title: "Edited a savings goal", subject: data.name, amountMinor: data.targetMinor, changes }));
        } else {
          const goal = await db.savingsGoal.create({
            data: {
              ...data,
              userId: id,
              contributions: data.savedMinor > 0 ? { create: { userId: id, amountMinor: data.savedMinor, isOpeningBalance: true } } : undefined,
            },
          });
          log(async () => ({ action: "goal.created", area: "planning", entityId: goal.id, title: "Created a savings goal", subject: data.name, amountMinor: data.targetMinor, meta: { savedMinor: data.savedMinor } }));
        }
        break;
      }
      case "contributeToGoal": {
        if (!recordId) throw new Error("Missing goal id.");
        const amountMinor = z.object({ amountMinor: z.number().int().positive() }).parse(input.payload).amountMinor;
        const contribution = await db.$transaction(async (transaction) => {
          const goal = await transaction.savingsGoal.findFirstOrThrow({ where: { id: recordId, userId: id } });
          const addedMinor = Math.min(amountMinor, goal.targetMinor - goal.savedMinor);
          if (addedMinor <= 0) throw new Error("This goal is already complete.");
          const updated = await transaction.savingsGoal.updateMany({
            where: { id: goal.id, userId: id, savedMinor: goal.savedMinor },
            data: { savedMinor: { increment: addedMinor } },
          });
          if (!updated.count) throw new Error("The goal changed while this contribution was being added. Please try again.");
          await transaction.savingsGoalContribution.create({ data: { userId: id, goalId: goal.id, amountMinor: addedMinor } });
          return { name: goal.name, addedMinor, completed: goal.savedMinor + addedMinor >= goal.targetMinor };
        });
        log(async () => ({ action: "goal.contributed", area: "planning", entityId: recordId, title: contribution.completed ? "Reached a savings goal" : "Added to a savings goal", subject: contribution.name, amountMinor: contribution.addedMinor, meta: { completed: contribution.completed } }));
        break;
      }
      case "deleteGoal": {
        if (!recordId) throw new Error("Missing goal id.");
        const goal = await db.savingsGoal.findFirst({ where: { id: recordId, userId: id }, select: { name: true, savedMinor: true } });
        const removed = await db.savingsGoal.deleteMany({ where: { id: recordId, userId: id } });
        if (removed.count && goal) log(async () => ({ action: "goal.deleted", area: "planning", entityId: recordId, title: "Deleted a savings goal", subject: goal.name, amountMinor: goal.savedMinor }));
        break;
      }
      case "saveCustomCategory": {
        const category = await db.customCategory.create({ data: { ...categorySchema.parse(input.payload), userId: id } });
        log(async () => ({ action: "category.created", area: "categories", entityId: category.id, title: "Created a category", subject: category.name }));
        break;
      }
      case "updateCustomCategoryIcon": {
        if (!recordId) throw new Error("Missing category id.");
        const icon = z.object({ icon: categoryIconSchema }).parse(input.payload).icon;
        const before = await db.customCategory.findFirst({ where: { id: recordId, userId: id }, select: { name: true, icon: true } });
        const updated = await db.customCategory.updateMany({ where: { id: recordId, userId: id }, data: { icon } });
        if (!updated.count) throw new Error("Category not found.");
        if (before && before.icon !== icon) log(async () => ({ action: "category.icon_changed", area: "categories", entityId: recordId, title: "Changed a category icon", subject: before.name, changes: [{ field: "Icon", from: before.icon, to: icon }] }));
        break;
      }
      case "deleteCustomCategory": {
        if (!recordId) throw new Error("Missing category id.");
        const category = await db.customCategory.findFirstOrThrow({ where: { id: recordId, userId: id } });
        const [transactions, budgets] = await Promise.all([
          db.transaction.count({ where: { userId: id, category: category.id, OR: [{ deletedAt: null }, { deletedAt: { gte: new Date(Date.now() - TRANSACTION_UNDO_WINDOW_MS) } }] } }),
          db.budget.count({ where: { userId: id, category: category.id } }),
        ]);
        if (transactions || budgets) return NextResponse.json({ error: "This category is in use. Reassign its entries before deleting it." }, { status: 409 });
        await db.$transaction([
          db.customSubcategory.deleteMany({ where: { userId: id, categoryId: category.id } }),
          db.customCategory.delete({ where: { id: category.id } }),
        ]);
        log(async () => ({ action: "category.deleted", area: "categories", entityId: category.id, title: "Deleted a category", subject: category.name }));
        break;
      }
      case "saveCustomSubcategory": {
        const value = subcategorySchema.parse(input.payload);
        const categoryExists = CATEGORIES.some((category) => category.id === value.categoryId) || Boolean(await db.customCategory.findFirst({ where: { id: value.categoryId, userId: id }, select: { id: true } }));
        if (!categoryExists) throw new Error("Choose an available category.");
        if (SUBCATEGORIES[value.categoryId]?.options.some((name) => name.toLowerCase() === value.name.toLowerCase())) throw new Error("That subcategory already exists.");
        const duplicate = await db.customSubcategory.findFirst({ where: { userId: id, categoryId: value.categoryId, name: { equals: value.name, mode: "insensitive" } }, select: { id: true } });
        if (duplicate) throw new Error("That subcategory already exists.");
        const subcategory = await db.customSubcategory.create({ data: { ...value, userId: id } });
        log(async () => ({ action: "subcategory.created", area: "categories", entityId: subcategory.id, title: "Created a subcategory", subject: `${await categoryLabel(value.categoryId)} › ${value.name}` }));
        break;
      }
      case "deleteCustomSubcategory": {
        if (!recordId) throw new Error("Missing subcategory id.");
        const subcategory = await db.customSubcategory.findFirst({ where: { id: recordId, userId: id }, select: { name: true, categoryId: true } });
        const removed = await db.customSubcategory.deleteMany({ where: { id: recordId, userId: id } });
        if (removed.count && subcategory) log(async () => ({ action: "subcategory.deleted", area: "categories", entityId: recordId, title: "Deleted a subcategory", subject: `${await categoryLabel(subcategory.categoryId)} › ${subcategory.name}` }));
        break;
      }
      case "savePaymentAccount": {
        const user = await db.user.findUniqueOrThrow({ where: { id }, select: { pinHash: true } });
        if (!user.pinHash) return NextResponse.json({ error: "Set up a ledger PIN in Security before adding an account." }, { status: 409 });
        const value = paymentAccountSchema.parse(input.payload);
        const providerError = paymentAccountProviderError(value.type, value.provider);
        if (providerError) throw new Error(providerError);
        // Cash in hand collects every cash entry, so one per person; it stays private and has no account number.
        const isCash = value.type === "cash";
        const account = await db.$transaction(async (transaction) => {
          if (isCash && await transaction.paymentAccount.count({ where: { userId: id, type: "cash" } })) throw new Error("You already track Cash in hand.");
          return transaction.paymentAccount.create({ data: { ...value, provider: isCash ? CASH_PROVIDER : value.provider, accountTail: isCash ? null : value.accountTail ?? null, shared: isCash ? false : value.shared ?? false, balanceAsOf: asDate(value.balanceAsOf), balanceRecordedAt: new Date(), userId: id } });
        });
        log(async () => ({ action: "account.created", area: "accounts", entityId: account.id, title: "Added an account", subject: accountLabelOf(account), amountMinor: value.balanceMinor, meta: { balanceAsOf: value.balanceAsOf } }));
        break;
      }
      case "updatePaymentAccountTail": {
        if (!recordId) throw new Error("Missing payment account id.");
        const { accountTail } = z.object({ accountTail: accountTailSchema }).parse(input.payload);
        const before = await db.paymentAccount.findFirstOrThrow({ where: { id: recordId, userId: id }, select: { type: true, provider: true, label: true, accountTail: true } });
        if (before.type === "cash" && accountTail) throw new Error("Cash in hand has no account number.");
        await db.paymentAccount.updateMany({ where: { id: recordId, userId: id }, data: { accountTail } });
        if ((before.accountTail ?? null) !== accountTail) log(async () => ({ action: "account.tail_updated", area: "accounts", entityId: recordId, title: "Updated an account's last digits", subject: accountLabelOf(before), changes: [{ field: "Last digits", from: before.accountTail ?? null, to: accountTail }] }));
        break;
      }
      case "updatePaymentAccountBalance": {
        if (!recordId) throw new Error("Missing payment account id.");
        const value = accountBalanceSchema.parse(input.payload);
        const reconciled = await db.accountReconciliation.count({ where: { paymentAccountId: recordId, userId: id } });
        if (reconciled) return NextResponse.json({ error: "This account has an audit history. Use monthly reconciliation to update its balance." }, { status: 409 });
        const before = await db.paymentAccount.findFirstOrThrow({ where: { id: recordId, userId: id }, select: { type: true, provider: true, label: true, balanceMinor: true, balanceAsOf: true } });
        await db.paymentAccount.updateMany({ where: { id: recordId, userId: id }, data: { balanceMinor: value.balanceMinor, balanceAsOf: asDate(value.balanceAsOf), balanceRecordedAt: new Date() } });
        const changes = diffFields(before, { ...before, balanceMinor: value.balanceMinor, balanceAsOf: asDate(value.balanceAsOf) }, [{ key: "balanceMinor", label: "Balance", kind: "money" }, { key: "balanceAsOf", label: "As of", kind: "date" }]);
        if (changes.length) log(async () => ({ action: "account.balance_updated", area: "accounts", entityId: recordId, title: "Updated an account balance", subject: accountLabelOf(before), amountMinor: value.balanceMinor, changes }));
        break;
      }
      case "approveAccountReconciliation": {
        const value = accountReconciliationSchema.parse(input.payload);
        if (!value.checkedOn.startsWith(`${value.monthKey}-`)) throw new Error("The checked date must be inside the selected month.");
        const today = dateOnlyInTimeZone("Asia/Kathmandu");
        if (value.checkedOn > today) throw new Error("A reconciliation cannot be approved for a future date.");
        const reconciliation = await db.$transaction(async (transaction) => {
          const account = await transaction.paymentAccount.findFirstOrThrow({ where: { id: value.paymentAccountId, userId: id } });
          // Cash entries carry no account, so the lock a reconciliation places could not protect them.
          if (account.type === "cash") throw new Error("Cash in hand is not reconciled monthly. Count your cash and update its balance instead.");
          if (dateOnly(account.balanceAsOf)! > value.checkedOn) throw new Error(`This account is already checked through ${dateOnly(account.balanceAsOf)}.`);
          const duplicate = await transaction.accountReconciliation.count({ where: { paymentAccountId: account.id, monthKey: value.monthKey } });
          if (duplicate) throw new Error("This account already has an approved reconciliation for that month.");
          const [activityTransactions, activityTransfers] = await Promise.all([
            transaction.transaction.findMany({
              where: { userId: id, paymentAccountId: account.id, deletedAt: null, occurredOn: { lte: asDate(value.checkedOn) } },
              select: { paymentAccountId: true, kind: true, amountMinor: true, occurredOn: true, createdAt: true },
            }),
            transaction.accountTransfer.findMany({
              where: {
                userId: id,
                occurredOn: { lte: asDate(value.checkedOn) },
                OR: [{ fromAccountId: account.id }, { toAccountId: account.id }],
              },
              select: { fromAccountId: true, toAccountId: true, amountMinor: true, occurredOn: true, createdAt: true },
            }),
          ]);
          const anchor: PaymentAccount = {
            id: account.id,
            importId: account.importId,
            userId: account.userId,
            type: account.type as PaymentAccount["type"],
            provider: account.provider,
            label: account.label,
            balanceMinor: account.balanceMinor,
            balanceAsOf: dateOnly(account.balanceAsOf)!,
            balanceRecordedAt: account.balanceRecordedAt.toISOString(),
            currentBalanceMinor: account.balanceMinor,
            createdAt: account.createdAt.toISOString(),
          };
          const preview = expectedAccountBalanceThrough(
            anchor,
            activityTransactions.map((item) => ({ ...item, kind: item.kind as LedgerTransaction["kind"], occurredOn: dateOnly(item.occurredOn)!, createdAt: item.createdAt.toISOString() })),
            activityTransfers.map((item) => ({ ...item, occurredOn: dateOnly(item.occurredOn)!, createdAt: item.createdAt.toISOString() })),
            value.checkedOn,
          );
          const adjustmentMinor = value.actualBalanceMinor - preview.expectedBalanceMinor;
          if (adjustmentMinor !== 0 && !value.adjustmentNote) throw new Error("Explain the difference before approving this reconciliation.");
          const approvedAt = new Date();
          await transaction.accountReconciliation.create({
            data: {
              userId: id,
              paymentAccountId: account.id,
              monthKey: value.monthKey,
              checkedOn: asDate(value.checkedOn),
              startingBalanceMinor: account.balanceMinor,
              startingBalanceAsOf: account.balanceAsOf,
              incomeMinor: preview.incomeMinor,
              expenseMinor: preview.expenseMinor,
              transfersInMinor: preview.transfersInMinor,
              transfersOutMinor: preview.transfersOutMinor,
              expectedBalanceMinor: preview.expectedBalanceMinor,
              actualBalanceMinor: value.actualBalanceMinor,
              adjustmentMinor,
              adjustmentNote: value.adjustmentNote,
              approvedAt,
            },
          });
          await transaction.paymentAccount.update({
            where: { id: account.id },
            data: { balanceMinor: value.actualBalanceMinor, balanceAsOf: asDate(value.checkedOn), balanceRecordedAt: approvedAt },
          });
          return { account, expectedBalanceMinor: preview.expectedBalanceMinor, adjustmentMinor };
        }, { isolationLevel: "Serializable" });
        log(async () => ({
          action: "account.reconciled",
          area: "accounts",
          entityId: value.paymentAccountId,
          title: "Reconciled an account",
          subject: `${accountLabelOf(reconciliation.account)} · ${periodText(value.monthKey)}`,
          amountMinor: value.actualBalanceMinor,
          changes: reconciliation.adjustmentMinor ? [{ field: "Balance", from: { money: reconciliation.expectedBalanceMinor }, to: { money: value.actualBalanceMinor } }] : [],
          meta: { adjustmentMinor: reconciliation.adjustmentMinor, note: value.adjustmentNote || null, checkedOn: value.checkedOn },
        }));
        break;
      }
      case "resetAccountReconciliation": {
        if (!recordId) throw new Error("Missing payment account id.");
        resetReconciliationSchema.parse(input.payload);
        const reset = await db.$transaction(async (transaction) => {
          const account = await transaction.paymentAccount.findFirstOrThrow({ where: { id: recordId, userId: id }, select: { id: true, createdAt: true, type: true, provider: true, label: true } });
          const earliest = await transaction.accountReconciliation.findFirst({
            where: { paymentAccountId: account.id, userId: id },
            orderBy: [{ checkedOn: "asc" }, { approvedAt: "asc" }],
            select: { startingBalanceMinor: true, startingBalanceAsOf: true },
          });
          if (!earliest) throw new Error("This account has no reconciliation history to reset.");
          await transaction.paymentAccount.update({
            where: { id: account.id },
            data: { balanceMinor: earliest.startingBalanceMinor, balanceAsOf: earliest.startingBalanceAsOf, balanceRecordedAt: account.createdAt },
          });
          const removed = await transaction.accountReconciliation.deleteMany({ where: { paymentAccountId: account.id, userId: id } });
          return { account, removed: removed?.count ?? 0 };
        }, { isolationLevel: "Serializable" });
        log(async () => ({ action: "account.reconciliation_reset", area: "accounts", entityId: recordId, title: "Reset an account's reconciliations", subject: accountLabelOf(reset.account), meta: { removed: reset.removed } }));
        break;
      }
      case "deletePaymentAccount": {
        if (!recordId) throw new Error("Missing payment account id.");
        const { removeTransfers } = z.object({ removeTransfers: z.boolean().optional() }).parse(input.payload ?? {});
        const reconciled = await db.accountReconciliation.count({ where: { paymentAccountId: recordId, userId: id } });
        if (reconciled) return NextResponse.json({ error: "A reconciled account cannot be removed because that would erase its audit history." }, { status: 409 });
        const account = await db.paymentAccount.findFirst({ where: { id: recordId, userId: id }, select: { id: true, type: true, provider: true, label: true, balanceMinor: true } });
        if (!account) throw new Error("That account no longer exists.");
        const touchesAccount = { userId: id, OR: [{ fromAccountId: account.id }, { toAccountId: account.id }] };
        // Its transfers go with it and would silently move the other accounts' balances, so that needs an explicit yes.
        const transferCount = await db.accountTransfer.count({ where: touchesAccount });
        if (transferCount && !removeTransfers) return NextResponse.json({ error: `${accountLabelOf(account)} has ${transferCount} transfer${transferCount === 1 ? "" : "s"} with your other accounts. Removing it removes ${transferCount === 1 ? "that transfer" : "them"} too and changes those accounts' balances. Confirm to continue.` }, { status: 409 });
        const removal = await db.$transaction(async (transaction) => {
          // Online entries left without their account could not be saved again, so they become cash entries.
          const movedToCash = await transaction.transaction.updateMany({ where: { paymentAccountId: account.id, paymentMode: "online" }, data: { paymentMode: "cash", paymentAccountId: null } });
          const removedTransfers = transferCount ? await transaction.accountTransfer.deleteMany({ where: touchesAccount }) : { count: 0 };
          const removed = await transaction.paymentAccount.deleteMany({ where: { id: account.id, userId: id } });
          return { removed: removed.count, movedToCash: movedToCash.count, removedTransfers: removedTransfers.count };
        });
        if (removal.removed) log(async () => ({ action: "account.deleted", area: "accounts", entityId: recordId, title: "Removed an account", subject: accountLabelOf(account), meta: { transfersRemoved: removal.removedTransfers, entriesMovedToCash: removal.movedToCash } }));
        break;
      }
      case "saveTransfer": {
        const { clientRequestId, ...value } = transferSchema.parse(input.payload);
        // Ownership first, so another person's reconciliation dates are never read or reported.
        const owned = await db.paymentAccount.findMany({ where: { userId: id, id: { in: [value.fromAccountId, value.toAccountId] } }, select: { id: true } });
        if (owned.length !== 2) throw new Error("Both transfer accounts must belong to you.");
        await assertAccountDatesAreOpen([
          { paymentAccountId: value.fromAccountId, occurredOn: value.occurredOn },
          { paymentAccountId: value.toAccountId, occurredOn: value.occurredOn },
        ]);
        const data = { ...value, occurredOn: asDate(value.occurredOn) };
        if (recordId) {
          const existing = await db.accountTransfer.findFirst({ where: { id: recordId, userId: id } });
          if (!existing) throw new Error("That transfer no longer exists.");
          await assertAccountDatesAreOpen([
            { paymentAccountId: existing.fromAccountId, occurredOn: dateOnly(existing.occurredOn)!, createdAt: existing.createdAt.toISOString() },
            { paymentAccountId: existing.toAccountId, occurredOn: dateOnly(existing.occurredOn)!, createdAt: existing.createdAt.toISOString() },
          ]);
          await db.accountTransfer.updateMany({ where: { id: existing.id, userId: id }, data });
          log(async (): Promise<ActivityDraft | null> => {
            const describe = async (item: { fromAccountId: string; toAccountId: string; amountMinor: number; occurredOn: Date; note: string }) => ({ from: await accountName(item.fromAccountId), to: await accountName(item.toAccountId), amountMinor: item.amountMinor, occurredOn: item.occurredOn, note: item.note.trim() });
            const changes = diffFields(await describe(existing), await describe(data), [
              { key: "from", label: "From" }, { key: "to", label: "To" }, { key: "amountMinor", label: "Amount", kind: "money" }, { key: "occurredOn", label: "Date", kind: "date" }, { key: "note", label: "Note" },
            ]);
            return changes.length ? { action: "transfer.edited", area: "accounts", entityId: existing.id, title: "Edited a transfer", subject: `${await accountName(value.fromAccountId)} → ${await accountName(value.toAccountId)}`, amountMinor: value.amountMinor, changes } : null;
          });
          break;
        }
        let transferId: string;
        let created = true;
        try {
          transferId = (await db.accountTransfer.create({ data: { ...data, clientRequestId: clientRequestId ?? null, userId: id } })).id;
        } catch (error) {
          // A retry after a lost response finds the transfer the first attempt saved.
          const duplicate = typeof error === "object" && error !== null && "code" in error && error.code === "P2002" && clientRequestId
            ? await db.accountTransfer.findFirst({ where: { userId: id, clientRequestId }, select: { id: true } })
            : null;
          if (!duplicate) throw error;
          transferId = duplicate.id;
          created = false;
        }
        if (created) log(async () => ({ action: "transfer.created", area: "accounts", entityId: transferId, title: "Moved money between accounts", subject: `${await accountName(value.fromAccountId)} → ${await accountName(value.toAccountId)}`, amountMinor: value.amountMinor }));
        break;
      }
      case "deleteTransfer": {
        if (!recordId) throw new Error("Missing transfer id.");
        const existing = await db.accountTransfer.findFirstOrThrow({ where: { id: recordId, userId: id } });
        await assertAccountDatesAreOpen([
          { paymentAccountId: existing.fromAccountId, occurredOn: dateOnly(existing.occurredOn)!, createdAt: existing.createdAt.toISOString() },
          { paymentAccountId: existing.toAccountId, occurredOn: dateOnly(existing.occurredOn)!, createdAt: existing.createdAt.toISOString() },
        ]);
        await db.accountTransfer.deleteMany({ where: { id: recordId, userId: id } });
        log(async () => ({ action: "transfer.deleted", area: "accounts", entityId: recordId, title: "Deleted a transfer", subject: `${await accountName(existing.fromAccountId)} → ${await accountName(existing.toAccountId)}`, amountMinor: existing.amountMinor }));
        break;
      }
      case "saveDueItem": {
        const value = dueSchema.parse(input.payload);
        if (value.remindOn && value.remindOn > value.dueOn) return NextResponse.json({ error: "The reminder must be on or before the due date." }, { status: 400 });
        const { receipt, movement, linkTransactionId, ...dueValue } = value;
        const debt = isDebtKind(value.kind);
        // Lending and borrowing are never income or spending, so Lent/Borrowed always use the loan category.
        const category = debt ? LOAN_CATEGORY_ID : dueValue.category;
        const data = { ...dueValue, category, occurredOn: dueValue.occurredOn ? asDate(dueValue.occurredOn) : null, dueOn: asDate(dueValue.dueOn), remindOn: dueValue.remindOn ? asDate(dueValue.remindOn) : null };
        // `movement` is where lent money left from or borrowed money arrived in: "cash", one of your accounts, "link" for an
        // entry already in the ledger (`linkTransactionId`), or "none".
        if (movement === "link" && (!debt || !linkTransactionId)) throw new Error("Choose the entry this loan is.");
        const writesMovement = (choice: string | undefined) => choice !== "none" && choice !== "link";
        const movementAccountId = debt && movement && writesMovement(movement) && movement !== "cash" ? movement : null;
        if (movementAccountId) await assertHouseholdAccount(id, movementAccountId, false);
        const movementOn = dueValue.occurredOn ?? todayInput();
        const movementData = (dueId: string, accountId: string | null) => ({ ...dueOpeningMovement({ kind: value.kind, title: value.title, person: value.person, category }), amountMinor: value.amountMinor, occurredOn: asDate(movementOn), paymentMode: accountId ? "online" : "cash", paymentAccountId: accountId, clientRequestId: dueOpeningRequestId(dueId) });
        const movementLabel = async (accountId: string | null, recorded: boolean) => recorded ? await accountName(accountId) ?? "Cash" : "Not recorded";
        type CurrentLink = { linkedTransactionId: string | null; linkedRestoreCategory: string | null; linkedRestoreSubcategory: string | null };
        // The entry this save links, and the category it gives up when the whole entry is the loan. Left out on an edit, the link stays.
        const planLink = async (current: CurrentLink | null) => {
          const wantedId = !debt ? null : movement === "link" ? linkTransactionId! : movement === undefined ? current?.linkedTransactionId ?? null : null;
          if (!wantedId) return { id: null, label: null, restore: null };
          const same = wantedId === current?.linkedTransactionId;
          // A kept link whose entry has since been deleted simply ends; a new one must be a valid entry.
          if (same && !await db.transaction.findFirst({ where: { id: wantedId, userId: id, deletedAt: null }, select: { id: true } })) return { id: null, label: null, restore: null };
          const entry = await linkableEntry(wantedId, openingLinkKind(value.kind));
          const asItWas = same && current?.linkedRestoreCategory ? { category: current.linkedRestoreCategory, subcategory: current.linkedRestoreSubcategory } : { category: entry.category, subcategory: entry.subcategory };
          const others = await db.dueItem.aggregate({ where: { userId: id, linkedTransactionId: wantedId, ...(recordId ? { id: { not: recordId } } : {}) }, _sum: { amountMinor: true } });
          if ((others._sum.amountMinor ?? 0) + value.amountMinor > entry.amountMinor) throw new Error("This amount is more than is left of that entry once its other dues are counted.");
          const restore = linkMakesLoan(value.kind, value.amountMinor, { category: asItWas.category, amountMinor: entry.amountMinor }) ? asItWas : null;
          return { id: wantedId, label: await entryLabel(entry), restore };
        };
        type LinkPlan = Awaited<ReturnType<typeof planLink>>;
        const linkData = (plan: LinkPlan) => ({ linkedTransactionId: plan.id, linkedRestoreCategory: plan.restore?.category ?? null, linkedRestoreSubcategory: plan.restore?.subcategory ?? null });
        // Hands back what an old link changed when it ends or stops covering the whole entry, then files a whole linked entry as the loan.
        const applyLink = async (tx: Prisma.TransactionClient, current: CurrentLink | null, plan: LinkPlan) => {
          const currentId = current?.linkedTransactionId ?? null;
          const moved = currentId !== plan.id;
          if (currentId && current?.linkedRestoreCategory && (moved || !plan.restore)) await restoreLinkedEntry(tx, currentId, { category: current.linkedRestoreCategory, subcategory: current.linkedRestoreSubcategory });
          if (plan.id && plan.restore && (moved || !current?.linkedRestoreCategory)) await tx.transaction.updateMany({ where: { id: plan.id, userId: id }, data: { category: LOAN_CATEGORY_ID, subcategory: linkedLoanSubcategory(value.kind, "opening") } });
        };
        const linkLabel = (label: string | null) => `Linked: ${label ?? "an entry"}`;
        let dueItemId = recordId;
        if (recordId) {
          const existing = await db.dueItem.findFirstOrThrow({ where: { id: recordId, userId: id }, include: { payments: true } });
          const paid = existing.payments.reduce((sum, payment) => sum + payment.amountMinor, 0);
          if (paid && existing.kind !== value.kind) throw new Error("The due type cannot change after a repayment is recorded.");
          if (value.amountMinor < paid) throw new Error("The total amount cannot be less than the repayments already recorded.");
          await assertCategoryFits(dueDirection(value.kind), category, { kind: dueDirection(existing.kind as DueKind), category: existing.category });
          const opening = await db.transaction.findFirst({ where: { userId: id, clientRequestId: dueOpeningRequestId(existing.id) }, select: { id: true, kind: true, amountMinor: true, occurredOn: true, paymentAccountId: true, note: true, createdAt: true, deletedAt: true } });
          const live = Boolean(opening && !opening.deletedAt);
          // Left out, a recorded movement keeps its account and follows the new amount and date; "none", "link" or a non-loan type removes it.
          const keep = debt && (movement === undefined ? live : writesMovement(movement));
          const target = keep ? movementData(existing.id, movement === undefined ? opening?.paymentAccountId ?? null : movementAccountId) : null;
          const moves = Boolean(opening && target && (opening.deletedAt || opening.kind !== target.kind || opening.amountMinor !== target.amountMinor || dateOnly(opening.occurredOn) !== movementOn || opening.paymentAccountId !== target.paymentAccountId));
          if (opening && live && (!target || moves)) await assertAccountDatesAreOpen([{ paymentAccountId: opening.paymentAccountId, occurredOn: dateOnly(opening.occurredOn)!, createdAt: opening.createdAt.toISOString() }]);
          if (target && (!live || moves)) await assertAccountDatesAreOpen([{ paymentAccountId: target.paymentAccountId, occurredOn: movementOn }]);
          const link = await planLink(existing);
          await db.$transaction(async (tx) => {
            // Checked against the repayments as they were read, so a due that has changed since is left alone.
            await tx.dueItem.update({ where: { id: existing.id, updatedAt: existing.updatedAt }, data: { ...data, ...linkData(link) } });
            await applyLink(tx, existing, link);
            if (opening && live && !target) await tx.transaction.update({ where: { id: opening.id }, data: { deletedAt: new Date() } });
            else if (opening && target && (moves || opening.note !== target.note)) await tx.transaction.update({ where: { id: opening.id }, data: { ...target, deletedAt: null } });
            else if (!opening && target) await tx.transaction.create({ data: { ...target, userId: id } });
          });
          log(async (): Promise<ActivityDraft | null> => {
            const describe = async (item: { kind: string; title: string; person: string; amountMinor: number; category: string; dueOn: Date; remindOn: Date | null; note: string; annualRatePercent?: number | null }) => ({
              ...item, kind: DUE_KIND_LABELS[item.kind] ?? item.kind, category: await categoryLabel(item.category), rate: item.annualRatePercent == null ? null : `${item.annualRatePercent}% a year`,
          });
          const changes = diffFields(await describe(existing), await describe(data), [
            { key: "kind", label: "Type" }, { key: "title", label: "Title" }, { key: "person", label: "Person" }, { key: "amountMinor", label: "Amount", kind: "money" },
            { key: "category", label: "Category" }, { key: "dueOn", label: "Due", kind: "date" }, { key: "remindOn", label: "Reminder", kind: "date" }, { key: "note", label: "Note" }, { key: "rate", label: "Interest" },
          ]);
          if (receipt) changes.push({ field: "Receipt", from: null, to: "Attached" });
          const linkedBefore = existing.linkedTransactionId ? await db.transaction.findFirst({ where: { id: existing.linkedTransactionId }, select: { note: true, category: true } }) : null;
          const movementBefore = existing.linkedTransactionId ? linkLabel(linkedBefore ? await entryLabel(linkedBefore) : null) : await movementLabel(opening?.paymentAccountId ?? null, live);
          const movementAfter = link.id ? linkLabel(link.label) : await movementLabel(target?.paymentAccountId ?? null, Boolean(target));
          if (movementBefore !== movementAfter) changes.push({ field: value.kind === "borrowed" ? "Money arrived in" : "Money left from", from: movementBefore, to: movementAfter });
          return changes.length ? { action: "due.edited", area: "dues", entityId: recordId, title: "Edited a due", subject: value.title, amountMinor: value.amountMinor, changes } : null;
          });
        } else {
          await assertCategoryFits(dueDirection(value.kind), category);
          const recordMovement = debt && movement !== undefined && writesMovement(movement);
          if (recordMovement) await assertAccountDatesAreOpen([{ paymentAccountId: movementAccountId, occurredOn: movementOn }]);
          const link = await planLink(null);
          dueItemId = await db.$transaction(async (tx) => {
            const created = await tx.dueItem.create({ data: { ...data, ...linkData(link), userId: id } });
            await applyLink(tx, null, link);
            if (recordMovement) await tx.transaction.create({ data: { ...movementData(created.id, movementAccountId), userId: id } });
            return created.id;
          });
          log(async () => ({ action: "due.created", area: "dues", entityId: dueItemId, title: "Added a due", subject: value.title, amountMinor: value.amountMinor, meta: { kind: value.kind, type: DUE_KIND_LABELS[value.kind] ?? value.kind, dueOn: value.dueOn, movement: link.id ? linkLabel(link.label) : recordMovement ? await movementLabel(movementAccountId, true) : null } }));
        }
        if (receipt && dueItemId) {
          const oldReceipt = await db.receiptAttachment.findFirst({ where: { dueItemId, userId: id }, select: { storagePath: true } });
          const stored = await receiptData(receipt, id);
          await db.receiptAttachment.upsert({ where: { dueItemId }, update: stored, create: { ...stored, userId: id, dueItemId } });
          if (oldReceipt?.storagePath && oldReceipt.storagePath !== receipt.storagePath) {
            try { await removeStoredReceipts([oldReceipt.storagePath]); }
            catch (error) { console.warn("Saved the due but could not remove its replaced receipt file.", error); }
          }
        }
        break;
      }
      case "deleteDueItem": {
        if (!recordId) throw new Error("Missing due item id.");
        const receipt = await db.receiptAttachment.findFirst({ where: { dueItemId: recordId, userId: id }, select: { storagePath: true } });
        const due = await db.dueItem.findFirst({ where: { id: recordId, userId: id }, select: { title: true, amountMinor: true, linkedTransactionId: true, linkedRestoreCategory: true, linkedRestoreSubcategory: true, payments: { select: { transactionId: true, linked: true, linkedRestoreCategory: true, linkedRestoreSubcategory: true } } } });
        // The loan movements this due wrote (the lend or borrow itself and loan repayments) go with it; other ledger entries stay,
        // and entries it only linked get back any category the link changed.
        const paymentTransactionIds = due?.payments.flatMap((payment) => payment.transactionId && !payment.linked ? [payment.transactionId] : []) ?? [];
        const movements = due ? await db.transaction.findMany({ where: { userId: id, deletedAt: null, category: LOAN_CATEGORY_ID, OR: [{ clientRequestId: dueOpeningRequestId(recordId) }, { id: { in: paymentTransactionIds } }] }, select: { id: true, paymentAccountId: true, occurredOn: true, createdAt: true } }) : [];
        await assertAccountDatesAreOpen(movements.map((item) => ({ paymentAccountId: item.paymentAccountId, occurredOn: dateOnly(item.occurredOn)!, createdAt: item.createdAt.toISOString() })));
        const removed = await db.$transaction(async (tx) => {
          if (movements.length) await tx.transaction.updateMany({ where: { userId: id, id: { in: movements.map((item) => item.id) } }, data: { deletedAt: new Date() } });
          if (due) await restoreLinkedEntry(tx, due.linkedTransactionId, { category: due.linkedRestoreCategory, subcategory: due.linkedRestoreSubcategory });
          for (const payment of due?.payments ?? []) if (payment.linked) await restoreLinkedEntry(tx, payment.transactionId, { category: payment.linkedRestoreCategory, subcategory: payment.linkedRestoreSubcategory });
          return tx.dueItem.deleteMany({ where: { id: recordId, userId: id } });
        });
        try { await removeStoredReceipts([receipt?.storagePath]); }
        catch (error) { console.warn("Deleted the due but could not remove its receipt file.", error); }
        if (removed.count && due) log(async () => ({ action: "due.deleted", area: "dues", entityId: recordId, title: "Deleted a due", subject: due.title, amountMinor: due.amountMinor, meta: { movementsRemoved: movements.length } }));
        break;
      }
      case "snoozeDueItem": {
        if (!recordId) throw new Error("Missing due item id.");
        const { until } = z.object({ until: z.string().date() }).parse(input.payload);
        const due = await db.dueItem.findFirstOrThrow({ where: { id: recordId, userId: id } });
        if (due.status !== "open") throw new Error("This item is already settled.");
        await db.dueItem.update({ where: { id: due.id }, data: { snoozedUntil: asDate(until) } });
        log(async () => ({ action: "due.snoozed", area: "dues", entityId: due.id, title: "Snoozed a reminder", subject: due.title, changes: [{ field: "Remind again", from: null, to: { date: until } }] }));
        break;
      }
      case "recordDuePayment": {
        if (!recordId) throw new Error("Missing due item id.");
        const value = duePaymentSchema.parse(input.payload);
        const alreadyRecorded = async () => Boolean(value.clientRequestId && await db.duePayment.findFirst({ where: { userId: id, clientRequestId: value.clientRequestId }, select: { id: true } }));
        if (await alreadyRecorded()) break;
        const due = await db.dueItem.findFirstOrThrow({ where: { id: recordId, userId: id }, include: { payments: true } });
        if (due.status !== "open") throw new Error("This item is already settled.");
        const paid = due.payments.reduce((sum, payment) => sum + payment.amountMinor, 0);
        const amountMinor = Math.min(value.amountMinor, due.amountMinor - paid);
        if (amountMinor <= 0) throw new Error("This item has no remaining balance.");
        const linked = value.linkTransactionId ? await settlementLink(due, value.linkTransactionId, amountMinor) : null;
        const addToLedger = value.addToLedger && !linked;
        const accountId = addToLedger ? value.paymentAccountId ?? null : null;
        if (accountId) await assertHouseholdAccount(id, accountId, false);
        if (addToLedger) await assertAccountDatesAreOpen([{ paymentAccountId: accountId, occurredOn: value.occurredOn }]);
        const settled = paid + amountMinor >= due.amountMinor;
        try {
          await db.$transaction(async (tx) => {
            await claimDue(tx, due);
            let transactionId: string | null = linked?.entry.id ?? null;
            if (linked) await linked.apply(tx);
            if (addToLedger) {
              const transaction = await tx.transaction.create({ data: { userId: id, ...dueRepaymentMovement(due, value.note), amountMinor, occurredOn: asDate(value.occurredOn), paymentMode: accountId ? "online" : "cash", paymentAccountId: accountId } });
              transactionId = transaction.id;
            }
            await tx.duePayment.create({ data: { userId: id, dueItemId: due.id, amountMinor, occurredOn: asDate(value.occurredOn), note: value.note, transactionId, ...linked?.paymentData, clientRequestId: value.clientRequestId ?? null } });
            if (settled) await tx.dueItem.update({ where: { id: due.id }, data: { status: "completed", completedOn: asDate(value.occurredOn) } });
          });
        } catch (error) {
          if ((isDuplicateRequest(error) || isRecordGone(error)) && await alreadyRecorded()) break;
          throw error;
        }
        log(async () => ({ action: settled ? "due.settled" : "due.payment_recorded", area: "dues", entityId: due.id, title: settled ? "Settled a due" : "Recorded a repayment", subject: due.title, amountMinor, meta: { addedToLedger: addToLedger, via: addToLedger ? await accountName(accountId) ?? "Cash" : null, linked: linked ? await entryLabel(linked.entry) : null, remainingMinor: Math.max(0, due.amountMinor - paid - amountMinor) } }));
        break;
      }
      case "completeDueItem": {
        if (!recordId) throw new Error("Missing due item id.");
        const value = dueCompleteSchema.parse(input.payload);
        const alreadyRecorded = async () => Boolean(value.clientRequestId && await db.duePayment.findFirst({ where: { userId: id, clientRequestId: value.clientRequestId }, select: { id: true } }));
        if (await alreadyRecorded()) break;
        const due = await db.dueItem.findFirstOrThrow({ where: { id: recordId, userId: id }, include: { payments: true } });
        if (due.status !== "open") throw new Error("This item is already completed.");
        const paid = due.payments.reduce((sum, payment) => sum + payment.amountMinor, 0);
        const remaining = due.amountMinor - paid;
        if (remaining <= 0) throw new Error("This item has no remaining balance.");
        // A bill whose final amount differed is settled at what was actually paid, and its total follows.
        const amountMinor = value.amountMinor ?? remaining;
        const linked = value.linkTransactionId ? await settlementLink(due, value.linkTransactionId, amountMinor) : null;
        const addToLedger = value.addToLedger && !linked;
        const accountId = addToLedger ? value.paymentAccountId ?? null : null;
        if (accountId) await assertHouseholdAccount(id, accountId, false);
        if (addToLedger) await assertAccountDatesAreOpen([{ paymentAccountId: accountId, occurredOn: value.occurredOn }]);
        const occurredOn = asDate(value.occurredOn);
        try {
          await db.$transaction(async (tx) => {
            await claimDue(tx, due);
            let transactionId: string | null = linked?.entry.id ?? null;
            if (linked) await linked.apply(tx);
            if (addToLedger) {
              const transaction = await tx.transaction.create({ data: { userId: id, ...dueRepaymentMovement(due, isDebtKind(due.kind) ? "" : due.title), amountMinor, occurredOn, paymentMode: accountId ? "online" : "cash", paymentAccountId: accountId } });
              transactionId = transaction.id;
            }
            await tx.duePayment.create({ data: { userId: id, dueItemId: due.id, amountMinor, occurredOn, note: "Marked complete", transactionId, ...linked?.paymentData, clientRequestId: value.clientRequestId ?? null } });
            await tx.dueItem.update({ where: { id: due.id }, data: { status: "completed", completedOn: occurredOn, ...(amountMinor !== remaining ? { amountMinor: paid + amountMinor } : {}) } });
          });
        } catch (error) {
          if ((isDuplicateRequest(error) || isRecordGone(error)) && await alreadyRecorded()) break;
          throw error;
        }
        log(async () => ({ action: "due.settled", area: "dues", entityId: due.id, title: "Settled a due", subject: due.title, amountMinor, changes: amountMinor !== remaining ? [{ field: "Amount", from: { money: due.amountMinor }, to: { money: paid + amountMinor } }] : [], meta: { addedToLedger: addToLedger, via: addToLedger ? await accountName(accountId) ?? "Cash" : null, linked: linked ? await entryLabel(linked.entry) : null, remainingMinor: 0 } }));
        break;
      }
      case "deleteDuePayment": {
        if (!recordId) throw new Error("Missing repayment id.");
        const payment = await db.duePayment.findFirstOrThrow({ where: { id: recordId, userId: id }, include: { dueItem: { select: { id: true, title: true, status: true } } } });
        const latest = await db.duePayment.findFirst({ where: { userId: id, dueItemId: payment.dueItemId }, orderBy: [{ createdAt: "desc" }, { occurredOn: "desc" }], select: { id: true } });
        if (latest?.id !== payment.id) throw new Error("Only the latest repayment can be undone.");
        // An entry the payment only linked stays in the ledger (with its old category back); one the payment wrote is removed.
        const linked = payment.transactionId && !payment.linked ? await db.transaction.findFirst({ where: { id: payment.transactionId, userId: id, deletedAt: null }, select: { id: true, paymentAccountId: true, occurredOn: true, createdAt: true } }) : null;
        if (linked) await assertAccountDatesAreOpen([{ paymentAccountId: linked.paymentAccountId, occurredOn: dateOnly(linked.occurredOn)!, createdAt: linked.createdAt.toISOString() }]);
        await db.$transaction(async (tx) => {
          await tx.duePayment.deleteMany({ where: { id: payment.id, userId: id } });
          if (payment.linked) await restoreLinkedEntry(tx, payment.transactionId, { category: payment.linkedRestoreCategory, subcategory: payment.linkedRestoreSubcategory });
          if (linked) await tx.transaction.updateMany({ where: { id: linked.id, userId: id }, data: { deletedAt: new Date() } });
          await tx.dueItem.updateMany({ where: { id: payment.dueItemId, userId: id }, data: { status: "open", completedOn: null } });
        });
        log(async () => ({ action: "due.payment_deleted", area: "dues", entityId: payment.dueItemId, title: "Undid a repayment", subject: payment.dueItem.title, amountMinor: payment.amountMinor, meta: { reopened: payment.dueItem.status === "completed", removedFromLedger: Boolean(linked), ...(payment.linked ? { unlinked: true } : {}) } }));
        break;
      }
      case "saveSplitBill": {
        const value = splitBillSchema.parse(input.payload);
        // My share is ordinary spending; everyone else's share leaves the same account as one loan movement, owed back as one Lent due each.
        const requestIds = [`split:${value.clientRequestId}:mine`, `split:${value.clientRequestId}:lent`];
        const alreadySaved = async () => (await db.transaction.count({ where: { userId: id, clientRequestId: { in: requestIds } } })) > 0;
        if (await alreadySaved()) break;
        if (isLoanCategory(value.category)) throw new Error("Choose what the bill was for.");
        const builtIn = CATEGORIES.some((category) => category.id === value.category && category.kind !== "income");
        if (!builtIn && !await db.customCategory.findFirst({ where: { id: value.category, userId: id, kind: { in: ["expense", "both"] } }, select: { id: true } })) throw new Error("Choose an expense category for this bill.");
        if (value.paymentAccountId) await assertHouseholdAccount(id, value.paymentAccountId, false);
        await assertAccountDatesAreOpen([{ paymentAccountId: value.paymentAccountId, occurredOn: value.occurredOn }]);
        const label = await categoryLabel(value.category);
        const title = splitDueTitle(value.note, label);
        const othersMinor = value.totalMinor - value.myShareMinor;
        const paidWith = { paymentMode: value.paymentAccountId ? "online" : "cash", paymentAccountId: value.paymentAccountId };
        const occurredOn = asDate(value.occurredOn);
        const dueOn = asDate(splitDueDate(value.occurredOn));
        const people = value.shares.map((share) => share.person);
        let created = true;
        try {
          await db.$transaction(async (tx) => {
            if (value.myShareMinor > 0) await tx.transaction.create({ data: { userId: id, kind: "expense", category: value.category, amountMinor: value.myShareMinor, occurredOn, note: `${value.note || label} · my share`.slice(0, 240), ...paidWith, clientRequestId: requestIds[0] } });
            await tx.transaction.create({ data: { userId: id, kind: "expense", category: LOAN_CATEGORY_ID, subcategory: "Split bill", amountMinor: othersMinor, occurredOn, note: `Lent to ${people.join(", ")} · ${title}`.slice(0, 240), ...paidWith, clientRequestId: requestIds[1] } });
            await tx.dueItem.createMany({ data: value.shares.map((share) => ({ userId: id, kind: "lent", title, person: share.person, amountMinor: share.amountMinor, category: LOAN_CATEGORY_ID, occurredOn, dueOn, remindOn: null, note: `From a split bill${value.note ? `: ${value.note}` : ""}`.slice(0, 300) })) });
          });
        } catch (error) {
          if (!isDuplicateRequest(error) || !await alreadySaved()) throw error;
          created = false;
        }
        if (created) log(async () => ({ action: "due.split_created", area: "dues", title: "Split a bill", subject: title, amountMinor: value.totalMinor, meta: { people: people.length, myShareMinor: value.myShareMinor, lentMinor: othersMinor, via: await accountName(value.paymentAccountId) ?? "Cash" } }));
        break;
      }
      case "updateProfile": {
        // Only the settings sent are written, so two devices changing different settings never undo each other.
        const value = profileSchema.partial().parse(input.payload);
        const { pinHash, ...before } = await db.user.findUniqueOrThrow({ where: { id }, select: { pinHash: true, name: true, currency: true, hideAmounts: true, autoLockMinutes: true, calendarSystem: true, safeToSpendBufferMinor: true, emailReminders: true, browserReminders: true } });
        const provided = { name: value.displayName, currency: value.currency, hideAmounts: value.hideAmounts, autoLockMinutes: value.autoLockMinutes === undefined ? undefined : pinHash ? value.autoLockMinutes : 0, calendarSystem: value.calendarSystem, safeToSpendBufferMinor: value.safeToSpendBufferMinor, emailReminders: value.emailReminders, browserReminders: value.browserReminders };
        const update = Object.fromEntries(Object.entries(provided).filter(([, field]) => field !== undefined)) as Partial<typeof before>;
        const after = { ...before, ...update };
        if (Object.keys(update).length) await db.user.update({ where: { id }, data: update });
        const settingsView = (item: typeof before) => ({
          ...item,
          autoLockMinutes: item.autoLockMinutes ? `After ${item.autoLockMinutes} minute${item.autoLockMinutes === 1 ? "" : "s"}` : "Off",
          calendarSystem: item.calendarSystem === "BS" ? "Bikram Sambat" : "Gregorian",
        });
        const changes = diffFields(settingsView(before), settingsView(after), [
          { key: "name", label: "Display name" }, { key: "currency", label: "Currency" }, { key: "hideAmounts", label: "Hide amounts", kind: "flag" },
          { key: "autoLockMinutes", label: "Auto-lock" }, { key: "calendarSystem", label: "Calendar" }, { key: "safeToSpendBufferMinor", label: "Safe-to-spend buffer", kind: "money" },
          { key: "emailReminders", label: "Email reminders", kind: "flag" }, { key: "browserReminders", label: "Browser reminders", kind: "flag" },
        ]);
        if (changes.length) log(async () => ({ action: "settings.updated", area: "settings", title: changes.length === 1 ? `Changed ${changes[0].field.toLowerCase()}` : `Changed ${changes.length} settings`, changes }));
        break;
      }
      case "savePin": {
        const value = z.object({ pin: pinSchema, currentPin: z.string().optional() }).parse(input.payload);
        const user = await db.user.findUniqueOrThrow({ where: { id }, select: { pinHash: true } });
        if (user.pinHash) {
          const rejected = await checkCurrentPin(id, value.currentPin, user.pinHash, "Wrong current PIN entered while changing it");
          if (rejected) return rejected;
        }
        await db.user.update({ where: { id }, data: { pinHash: await hashPin(value.pin) } });
        log(async () => ({ action: user.pinHash ? "pin.changed" : "pin.set", area: "security", title: user.pinHash ? "Changed your ledger PIN" : "Set a ledger PIN" }));
        break;
      }
      case "removePin": {
        const value = z.object({ currentPin: pinSchema }).parse(input.payload);
        const user = await db.user.findUniqueOrThrow({ where: { id }, select: { pinHash: true } });
        if (!user.pinHash) return NextResponse.json({ error: "Current PIN did not match." }, { status: 401 });
        const rejected = await checkCurrentPin(id, value.currentPin, user.pinHash, "Wrong current PIN entered while removing it");
        if (rejected) return rejected;
        await db.user.update({ where: { id }, data: { pinHash: null, autoLockMinutes: 0 } });
        log(async () => ({ action: "pin.removed", area: "security", title: "Removed your ledger PIN" }));
        break;
      }
      case "sendDueReminders": {
        // The 07:00 cron (/api/cron/reminders) normally sends this; the first app open of the day is the fallback.
        // Either way the day is recorded only after the email went out.
        const result = await sendReminderEmail(id, { appUrl: options.origin });
        // Not 2xx, so the app tries again the next time it opens today.
        if (result === "failed") return NextResponse.json({ error: "Could not send the reminder email." }, { status: 502 });
        return NextResponse.json({ ok: true, result });
      }
      case "inviteHousehold": {
        const email = z.object({ email: z.string().trim().email().max(120) }).parse(input.payload).email.toLowerCase();
        const me = await db.user.findUniqueOrThrow({ where: { id }, select: { email: true, name: true } });
        if (email === me.email.toLowerCase()) throw new Error("Invite the other person's email.");
        const taken = await db.householdMember.findUnique({ where: { email } });
        if (taken) throw new Error("That email already belongs to a household.");
        const existing = await db.householdMember.findFirst({ where: { userId: id, status: "active" }, include: { household: { include: { members: true } } } });
        let householdId = existing?.householdId;
        if (existing) {
          if (existing.role !== "owner") throw new Error("Only the person who started the household can invite someone.");
          if (existing.household.members.length >= 2) throw new Error("A household ledger is for two people.");
        } else {
          const created = await db.household.create({ data: { name: "Shared ledger", members: { create: { userId: id, email: me.email.toLowerCase(), name: me.name, role: "owner", status: "active" } } } });
          householdId = created.id;
        }
        const invite = await db.householdMember.create({ data: { householdId: householdId!, email, name: "", role: "member", status: "invited" } });
        // The emailed link is the only way to accept, so an invite that could not be sent is withdrawn rather than left unusable.
        const link = `${options.origin}/profile?${HOUSEHOLD_INVITE_PARAM}=${householdInviteToken(invite.id, email)}`;
        const sent = await sendLedgerEmail(email, "Join a SaveYoRupee household", `<p>${escapeHtml(me.name)} invited you to a shared ledger.</p><p><a href="${escapeHtml(link)}">Open the invite</a> and accept while signed in as ${escapeHtml(email)}.</p>`)
          .catch((error: unknown) => { console.warn("Household invite email failed.", error); return "failed" as const; });
        if (sent === "logged") console.info(`[SaveYoRupee] Household invite link for ${email}: ${link}`);
        if (sent === "failed" || sent === "unconfigured") {
          await db.householdMember.delete({ where: { id: invite.id } });
          throw new Error("Could not send the invite email. Try again later.");
        }
        log(async () => ({ action: "household.invited", area: "household", title: "Invited someone to your household", subject: email }));
        break;
      }
      case "acceptHousehold": {
        const { token } = z.object({ token: z.string().max(100).optional() }).parse(input.payload ?? {});
        const me = await db.user.findUniqueOrThrow({ where: { id }, select: { email: true, name: true } });
        const invite = await db.householdMember.findFirst({ where: { email: me.email.toLowerCase(), status: "invited" } });
        if (!invite) throw new Error("There is no household invite for this email.");
        // Sign-up does not verify addresses: the emailed link proves this person can read the invited inbox.
        if (!token || !isHouseholdInviteToken(token, invite.id, invite.email)) throw new Error("Open the invite link from your email to accept.");
        const already = await db.householdMember.findFirst({ where: { userId: id, status: "active" } });
        if (already) throw new Error("You already belong to a household.");
        await db.householdMember.update({ where: { id: invite.id }, data: { userId: id, status: "active", name: me.name } });
        log(async () => ({ action: "household.joined", area: "household", entityId: invite.householdId, title: "Joined a household" }));
        break;
      }
      case "removeHouseholdMember": {
        const email = z.object({ email: z.string().trim().email() }).parse(input.payload).email.toLowerCase();
        const mine = await db.householdMember.findFirst({ where: { userId: id, status: "active", role: "owner" } });
        if (!mine) throw new Error("Only the person who started the household can remove someone.");
        const removed = await db.householdMember.deleteMany({ where: { householdId: mine.householdId, email, role: "member" } });
        if (!removed.count) throw new Error("That person is not in your household.");
        log(async () => ({ action: "household.member_removed", area: "household", entityId: mine.householdId, title: "Removed someone from your household", subject: email }));
        break;
      }
      case "leaveHousehold": {
        const mine = await db.householdMember.findFirst({ where: { userId: id, status: "active" }, include: { household: { include: { members: true } } } });
        if (!mine) throw new Error("You are not in a household.");
        if (mine.role === "owner") {
          if (mine.household.members.length > 1) throw new Error("Remove the other person before closing the household.");
          await db.household.delete({ where: { id: mine.householdId } });
          log(async () => ({ action: "household.closed", area: "household", entityId: mine.householdId, title: "Closed your household" }));
        } else {
          await db.householdMember.delete({ where: { id: mine.id } });
          log(async () => ({ action: "household.left", area: "household", entityId: mine.householdId, title: "Left a household" }));
        }
        break;
      }
      case "setPaymentAccountShared": {
        if (!recordId) throw new Error("Missing payment account id.");
        const value = z.object({ shared: z.boolean() }).parse(input.payload);
        const before = await db.paymentAccount.findFirst({ where: { id: recordId, userId: id }, select: { type: true, provider: true, label: true, shared: true } });
        // Its balance is built from your own cash entries, which a partner's ledger cannot see.
        if (before?.type === "cash" && value.shared) throw new Error("Cash in hand stays private to you.");
        const updated = await db.paymentAccount.updateMany({ where: { id: recordId, userId: id }, data: { shared: value.shared } });
        if (!updated.count) throw new Error("That account is not yours to share.");
        if (before && before.shared !== value.shared) log(async () => ({ action: value.shared ? "account.shared" : "account.unshared", area: "household", entityId: recordId, title: value.shared ? "Shared an account with your household" : "Stopped sharing an account", subject: accountLabelOf(before) }));
        break;
      }
      default: return NextResponse.json({ error: "Unknown ledger action." }, { status: 400 });
    }
    const entries = await flushActivity();
    if (options.withLedger === false) return NextResponse.json({ activity: entries });
    return NextResponse.json({ ...serialize(await loadLedger(id)), activity: entries });
  } catch (error) {
    // Validation and deliberate messages stay at 400; database and library errors are logged and never echoed.
    const { status, message, unexpected } = serverErrorResponse(error);
    if (unexpected) console.error("Ledger action failed.", error);
    return NextResponse.json({ error: message }, { status });
  }
}
