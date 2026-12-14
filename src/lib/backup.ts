import { differenceInCalendarDays, parseISO } from "date-fns";
import { z } from "zod";
import { ACTIVITY_RETENTION_DAYS } from "./activity-log";
import { CATEGORIES } from "./categories";
import { CATEGORY_ICON_NAMES } from "./category-icons";
import { dueOpeningRequestId } from "./dues";
import { RECEIPT_MAX_BYTES, RECEIPT_TYPES } from "./receipts";
import { STORAGE_PERIOD_KEY, todayInAppZone } from "./period";
import { TRANSACTION_GROUP_ICON_NAMES } from "./transaction-groups";

export const BACKUP_VERSION = "1";
export const BACKUP_HEADER = ["backup_version", "entity", "backup_id", "payload_json"] as const;
export const BACKUP_MAX_BYTES = 75 * 1024 * 1024;
/** The most rows one backup may hold. Download and restore share it, so every backup the app hands out can be restored. */
export const BACKUP_MAX_RECORDS = 100_000;
export const BACKUP_TOO_MANY_RECORDS = `A backup can contain at most ${BACKUP_MAX_RECORDS.toLocaleString("en-US")} records.`;

const date = z.string().date();
const dateTime = z.string().datetime({ offset: true });
const nullableDate = date.nullable();
const optionalRelation = z.string().min(1).max(200).nullable();

export const backupEntitySchemas = {
  metadata: z.object({
    app: z.literal("SaveYoRupee"),
    exportedAt: dateTime,
  }),
  profile: z.object({
    displayName: z.string().trim().min(1).max(50),
    currency: z.enum(["NPR", "USD", "AUD"]),
    hideAmounts: z.boolean(),
    autoLockMinutes: z.number().int().min(0).max(120),
    learningEnabled: z.boolean().default(false),
    // Added later: optional so older backups still restore, keeping the current setting when absent.
    calendarSystem: z.enum(["AD", "BS"]).optional(),
    safeToSpendBufferMinor: z.number().int().min(0).max(1_000_000_000).optional(),
    emailReminders: z.boolean().optional(),
    browserReminders: z.boolean().optional(),
  }),
  custom_category: z.object({
    name: z.string().trim().min(1).max(30),
    kind: z.enum(["income", "expense", "both"]),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    icon: z.enum(CATEGORY_ICON_NAMES).default("tag"),
    createdAt: dateTime,
    updatedAt: dateTime,
  }),
  custom_subcategory: z.object({
    categoryId: z.string().min(1).max(200),
    name: z.string().trim().min(1).max(80),
    icon: z.enum(CATEGORY_ICON_NAMES),
    createdAt: dateTime,
    updatedAt: dateTime,
  }),
  saved_place: z.object({
    name: z.string().trim().min(1).max(60),
    icon: z.enum(["pin", "home", "work", "food", "shopping", "health", "favorite"]),
    address: z.string().trim().max(240),
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    createdAt: dateTime,
    updatedAt: dateTime,
    lastUsedAt: dateTime,
  }),
  payment_account: z.object({
    importId: z.string().uuid().optional(),
    type: z.enum(["mobile_banking", "esewa", "khalti", "connect_ips", "ime_pay", "cash", "other"]),
    provider: z.string().trim().min(1).max(100),
    label: z.string().trim().max(60),
    accountTail: z.string().regex(/^\d{3,4}$/).nullable().optional(),
    shared: z.boolean().optional(),
    balanceMinor: z.number().int(),
    balanceAsOf: date,
    balanceRecordedAt: dateTime,
    createdAt: dateTime,
    updatedAt: dateTime,
  }),
  transaction_group: z.object({
    name: z.string().trim().min(1).max(60),
    icon: z.enum(TRANSACTION_GROUP_ICON_NAMES),
    startOn: nullableDate,
    endOn: nullableDate,
    note: z.string().max(240),
    createdAt: dateTime,
    updatedAt: dateTime,
  }),
  transaction: z.object({
    kind: z.enum(["income", "expense"]),
    category: z.string().min(1).max(200),
    amountMinor: z.number().int().positive(),
    occurredOn: date,
    note: z.string().max(240),
    subcategory: z.string().max(80).nullable(),
    area: z.string().max(120).nullable(),
    paymentMode: z.enum(["cash", "cheque", "online"]),
    shared: z.boolean().optional(),
    paymentAccountId: optionalRelation,
    locationLabel: z.string().max(120).nullable(),
    locationAddress: z.string().max(240).nullable(),
    locationLatitude: z.number().min(-90).max(90).nullable(),
    locationLongitude: z.number().min(-180).max(180).nullable(),
    locationAccuracy: z.number().int().positive().max(100_000).nullable(),
    locationSource: z.enum(["pin", "search", "current_location", "saved"]).nullable(),
    savedPlaceId: optionalRelation,
    receiptScanId: optionalRelation,
    // Added later: optional so older backups still restore, ungrouped.
    groupId: optionalRelation.optional(),
    // Links a loan's opening movement to its due ("due-open:<due id>") and keeps split-bill rows idempotent.
    clientRequestId: z.string().min(1).max(200).nullable().optional(),
    createdAt: dateTime,
    updatedAt: dateTime,
  }).superRefine((value, context) => {
    if (value.paymentMode === "online" && !value.paymentAccountId) context.addIssue({ code: "custom", path: ["paymentAccountId"], message: "Online transactions require an account." });
    if (value.paymentMode !== "online" && value.paymentAccountId) context.addIssue({ code: "custom", path: ["paymentAccountId"], message: "Only online transactions may reference an account." });
  }),
  account_transfer: z.object({
    fromAccountId: z.string().min(1).max(200),
    toAccountId: z.string().min(1).max(200),
    amountMinor: z.number().int().positive(),
    occurredOn: date,
    note: z.string().max(240),
    createdAt: dateTime,
  }).refine((value) => value.fromAccountId !== value.toAccountId, "A transfer needs two different accounts."),
  account_reconciliation: z.object({
    paymentAccountId: z.string().min(1).max(200),
    monthKey: z.string().regex(/^\d{4}-\d{2}$/),
    checkedOn: date,
    startingBalanceMinor: z.number().int(),
    startingBalanceAsOf: date,
    incomeMinor: z.number().int().nonnegative(),
    expenseMinor: z.number().int().nonnegative(),
    transfersInMinor: z.number().int().nonnegative(),
    transfersOutMinor: z.number().int().nonnegative(),
    expectedBalanceMinor: z.number().int(),
    actualBalanceMinor: z.number().int(),
    adjustmentMinor: z.number().int(),
    adjustmentNote: z.string().max(300),
    approvedAt: dateTime,
    createdAt: dateTime,
  }).superRefine((value, context) => {
    if (!value.checkedOn.startsWith(`${value.monthKey}-`)) context.addIssue({ code: "custom", path: ["checkedOn"], message: "Reconciliation date must be inside its month." });
    if (value.actualBalanceMinor - value.expectedBalanceMinor !== value.adjustmentMinor) context.addIssue({ code: "custom", path: ["adjustmentMinor"], message: "Reconciliation adjustment does not match its balances." });
    if (value.adjustmentMinor !== 0 && !value.adjustmentNote.trim()) context.addIssue({ code: "custom", path: ["adjustmentNote"], message: "A reconciliation difference requires an explanation." });
  }),
  budget: z.object({
    monthKey: z.string().regex(STORAGE_PERIOD_KEY),
    category: z.string().min(1).max(200),
    amountMinor: z.number().int().positive(),
    shared: z.boolean().optional(),
    createdAt: dateTime,
    updatedAt: dateTime,
  }),
  recurring_entry: z.object({
    kind: z.enum(["income", "expense"]),
    category: z.string().min(1).max(200),
    amountMinor: z.number().int().positive(),
    note: z.string().max(240),
    tags: z.array(z.string().max(40)).max(8),
    paymentAccountId: optionalRelation.optional(),
    dayOfMonth: z.number().int().min(1).max(31).nullable().optional(),
    recurrenceUnit: z.enum(["day", "week", "month", "year"]).optional(),
    recurrenceInterval: z.number().int().min(1).max(365).optional(),
    anchorDate: date.optional(),
    nextDueOn: date,
    active: z.boolean(),
    createdAt: dateTime,
    updatedAt: dateTime,
  }),
  savings_goal: z.object({
    name: z.string().trim().min(1).max(80),
    targetMinor: z.number().int().positive(),
    savedMinor: z.number().int().min(0),
    targetDate: nullableDate,
    createdAt: dateTime,
    updatedAt: dateTime,
  }),
  savings_goal_contribution: z.object({
    goalId: z.string().min(1).max(200),
    amountMinor: z.number().int().positive(),
    isOpeningBalance: z.boolean(),
    createdAt: dateTime,
  }),
  due_item: z.object({
    kind: z.enum(["payment", "receivable", "lent", "borrowed"]),
    title: z.string().trim().min(1).max(100),
    person: z.string().max(80),
    amountMinor: z.number().int().positive(),
    category: z.string().min(1).max(200),
    occurredOn: nullableDate,
    dueOn: date,
    remindOn: nullableDate,
    snoozedUntil: nullableDate,
    note: z.string().max(300),
    status: z.enum(["open", "completed"]),
    annualRatePercent: z.number().min(0).max(200).nullable().optional(),
    completedOn: nullableDate,
    // Added later: optional so older backups still restore, unlinked. The entry a loan's opening points at, and the category it gives back when unlinked.
    linkedTransactionId: optionalRelation.optional(),
    linkedRestoreCategory: z.string().min(1).max(200).nullable().optional(),
    linkedRestoreSubcategory: z.string().max(80).nullable().optional(),
    createdAt: dateTime,
    updatedAt: dateTime,
  }),
  due_payment: z.object({
    dueItemId: z.string().min(1).max(200),
    amountMinor: z.number().int().positive(),
    occurredOn: date,
    note: z.string().max(240),
    transactionId: optionalRelation,
    // Added later: the entry was already in the ledger, so undoing this payment only unlinks it.
    linked: z.boolean().optional(),
    linkedRestoreCategory: z.string().min(1).max(200).nullable().optional(),
    linkedRestoreSubcategory: z.string().max(80).nullable().optional(),
    createdAt: dateTime,
  }),
  receipt: z.object({
    transactionId: optionalRelation,
    dueItemId: optionalRelation,
    name: z.string().trim().min(1).max(120),
    mimeType: z.enum(RECEIPT_TYPES as [string, ...string[]]),
    size: z.number().int().positive().max(RECEIPT_MAX_BYTES),
    contentBase64: z.string().min(1),
    contentSha256: z.string().regex(/^[0-9a-f]{64}$/),
    createdAt: dateTime,
  }).superRefine((value, context) => {
    if (Boolean(value.transactionId) === Boolean(value.dueItemId)) {
      context.addIssue({ code: "custom", message: "A receipt must belong to exactly one transaction or due." });
    }
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value.contentBase64) || base64ByteLength(value.contentBase64) !== value.size) {
      context.addIssue({ code: "custom", path: ["contentBase64"], message: "Receipt content does not match its declared size." });
    }
  }),
  receipt_scan: z.object({
    name: z.string().trim().min(1).max(120),
    mimeType: z.enum(RECEIPT_TYPES as [string, ...string[]]),
    size: z.number().int().positive().max(RECEIPT_MAX_BYTES),
    contentBase64: z.string().min(1),
    contentSha256: z.string().regex(/^[0-9a-f]{64}$/),
    createdAt: dateTime,
  }).superRefine((value, context) => {
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value.contentBase64) || base64ByteLength(value.contentBase64) !== value.size) {
      context.addIssue({ code: "custom", path: ["contentBase64"], message: "Receipt content does not match its declared size." });
    }
  }),
} as const;

export type BackupEntity = keyof typeof backupEntitySchemas;
export type BackupPayload<E extends BackupEntity> = z.infer<(typeof backupEntitySchemas)[E]>;
export type BackupRecord = { entity: BackupEntity; backupId: string; payload: unknown };

export interface ParsedBackup {
  metadata: z.infer<typeof backupEntitySchemas.metadata>;
  records: BackupRecord[];
  counts: Record<string, number>;
}

function base64ByteLength(value: string) {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return Math.floor(value.length * 3 / 4) - padding;
}

function encodeCell(value: string) {
  return `"${value.replaceAll('"', '""')}"`;
}

export function serializeBackupCsv(records: readonly BackupRecord[]) {
  if (records.length > BACKUP_MAX_RECORDS) throw new Error(`${BACKUP_TOO_MANY_RECORDS} This ledger has ${records.length.toLocaleString("en-US")}, so the backup was not created.`);
  return [
    BACKUP_HEADER.map(encodeCell).join(","),
    ...records.map((record) => [
      BACKUP_VERSION,
      record.entity,
      record.backupId,
      JSON.stringify(record.payload),
    ].map(encodeCell).join(",")),
  ].join("\r\n");
}

export function parseCsvRows(input: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;

  for (let index = 0; index < input.length; index += 1) {
    const character = input[index];
    if (quoted) {
      if (character === '"' && input[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else if (character === '"') quoted = false;
      else cell += character;
      continue;
    }
    if (character === '"') quoted = true;
    else if (character === ",") {
      row.push(cell);
      cell = "";
    } else if (character === "\n" || character === "\r") {
      if (character === "\r" && input[index + 1] === "\n") index += 1;
      row.push(cell);
      if (row.some((value) => value.length)) rows.push(row);
      row = [];
      cell = "";
    } else cell += character;
  }
  if (quoted) throw new Error("The backup CSV has an unclosed quoted field.");
  if (cell.length || row.length) {
    row.push(cell);
    if (row.some((value) => value.length)) rows.push(row);
  }
  return rows;
}

function relationIds(records: readonly BackupRecord[], entity: BackupEntity) {
  return new Set(records.filter((record) => record.entity === entity).map((record) => record.backupId));
}

export function parseBackupCsv(input: string): ParsedBackup {
  if (new TextEncoder().encode(input).byteLength > BACKUP_MAX_BYTES) throw new Error("Keep backup files under 75 MB.");
  const rows = parseCsvRows(input.replace(/^\uFEFF/, ""));
  const header = rows.shift();
  if (!header || header.length !== BACKUP_HEADER.length || header.some((value, index) => value !== BACKUP_HEADER[index])) {
    throw new Error("This is not a SaveYoRupee full-backup CSV.");
  }
  if (rows.length > BACKUP_MAX_RECORDS) throw new Error(BACKUP_TOO_MANY_RECORDS);

  const records: BackupRecord[] = [];
  const seen = new Set<string>();
  for (const [index, row] of rows.entries()) {
    if (row.length !== 4) throw new Error(`Backup row ${index + 2} must contain four columns.`);
    const [version, rawEntity, backupId, payloadJson] = row;
    if (version !== BACKUP_VERSION) throw new Error(`Backup version ${version || "unknown"} is not supported.`);
    if (!(rawEntity in backupEntitySchemas)) throw new Error(`Backup row ${index + 2} has an unknown entity.`);
    if (!backupId || backupId.length > 200) throw new Error(`Backup row ${index + 2} has an invalid ID.`);
    const key = `${rawEntity}:${backupId}`;
    if (seen.has(key)) throw new Error(`Backup row ${index + 2} duplicates ${key}.`);
    seen.add(key);
    let decoded: unknown;
    try {
      decoded = JSON.parse(payloadJson);
    } catch {
      throw new Error(`Backup row ${index + 2} contains invalid data.`);
    }
    const entity = rawEntity as BackupEntity;
    const result = backupEntitySchemas[entity].safeParse(decoded);
    if (!result.success) throw new Error(`Backup row ${index + 2} is invalid: ${result.error.issues[0]?.message ?? "invalid data"}`);
    records.push({ entity, backupId, payload: result.data });
  }

  const metadataRows = records.filter((record) => record.entity === "metadata");
  const profileRows = records.filter((record) => record.entity === "profile");
  if (metadataRows.length !== 1 || profileRows.length !== 1) throw new Error("A backup must contain exactly one metadata row and one profile row.");

  const accountIds = relationIds(records, "payment_account");
  const categoryIds = relationIds(records, "custom_category");
  const placeIds = relationIds(records, "saved_place");
  const transactionIds = relationIds(records, "transaction");
  const goalIds = relationIds(records, "savings_goal");
  const dueIds = relationIds(records, "due_item");
  const receiptScanIds = relationIds(records, "receipt_scan");
  const groupIds = relationIds(records, "transaction_group");
  for (const record of records) {
    const payload = record.payload as Record<string, unknown>;
    const requireRelation = (field: string, ids: Set<string>) => {
      const value = payload[field];
      if (typeof value === "string" && !ids.has(value)) throw new Error(`${record.entity} ${record.backupId} references a missing ${field}.`);
    };
    if (record.entity === "custom_subcategory") {
      const categoryId = payload.categoryId;
      if (typeof categoryId === "string" && !CATEGORIES.some((category) => category.id === categoryId) && !categoryIds.has(categoryId)) throw new Error(`custom_subcategory ${record.backupId} references a missing categoryId.`);
    } else if (record.entity === "transaction") {
      requireRelation("paymentAccountId", accountIds);
      requireRelation("savedPlaceId", placeIds);
      requireRelation("receiptScanId", receiptScanIds);
      requireRelation("groupId", groupIds);
    } else if (record.entity === "account_transfer") {
      requireRelation("fromAccountId", accountIds);
      requireRelation("toAccountId", accountIds);
    } else if (record.entity === "account_reconciliation") {
      requireRelation("paymentAccountId", accountIds);
    } else if (record.entity === "recurring_entry") {
      requireRelation("paymentAccountId", accountIds);
    } else if (record.entity === "savings_goal_contribution") requireRelation("goalId", goalIds);
    else if (record.entity === "due_item") requireRelation("linkedTransactionId", transactionIds);
    else if (record.entity === "due_payment") {
      requireRelation("dueItemId", dueIds);
      requireRelation("transactionId", transactionIds);
    } else if (record.entity === "receipt") {
      requireRelation("transactionId", transactionIds);
      requireRelation("dueItemId", dueIds);
    }
  }

  const reconciliationMonths = new Set<string>();
  for (const record of records.filter((item) => item.entity === "account_reconciliation")) {
    const payload = record.payload as BackupPayload<"account_reconciliation">;
    const key = `${payload.paymentAccountId}:${payload.monthKey}`;
    if (reconciliationMonths.has(key)) throw new Error(`Backup contains more than one reconciliation for ${payload.monthKey} on the same account.`);
    reconciliationMonths.add(key);
  }

  const counts = records.reduce<Record<string, number>>((result, record) => {
    if (record.entity !== "metadata" && record.entity !== "profile") result[record.entity] = (result[record.entity] ?? 0) + 1;
    return result;
  }, {});
  return {
    metadata: metadataRows[0].payload as z.infer<typeof backupEntitySchemas.metadata>,
    records,
    counts,
  };
}

/**
 * A restored transaction's request id. Every due gets a new id on restore, so a loan's opening movement
 * ("due-open:<old due id>") is pointed at the new due; one whose due is not in the backup loses its link.
 */
export function restoredRequestId(value: string | null | undefined, dueIds: ReadonlyMap<string, string>) {
  if (!value) return null;
  const prefix = dueOpeningRequestId("");
  if (!value.startsWith(prefix)) return value;
  const dueId = dueIds.get(value.slice(prefix.length));
  return dueId ? dueOpeningRequestId(dueId) : null;
}

/** "Last backup: 3 days ago", counted in Nepal calendar days. Downloads are known from Logs, which keep 90 days. */
export function lastBackupSummary(lastBackupAt: string | null, now = new Date()): { label: string; stale: boolean } {
  if (!lastBackupAt) return { label: `No backup downloaded in the last ${ACTIVITY_RETENTION_DAYS} days`, stale: true };
  const days = Math.max(0, differenceInCalendarDays(parseISO(todayInAppZone(now)), parseISO(todayInAppZone(new Date(lastBackupAt)))));
  return { label: days === 0 ? "Last backup: today" : days === 1 ? "Last backup: yesterday" : `Last backup: ${days} days ago`, stale: days >= 30 };
}

/** Festival envelopes are keyed `FEST:<season>-<year>`; every other budget is a month. */
export const budgetScopeFor = (monthKey: string) => monthKey.startsWith("FEST:") ? "festival" : "month";

export function isFullBackupCsv(input: string) {
  const firstLine = input.replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0] ?? "";
  return firstLine.includes("backup_version") && firstLine.includes("payload_json");
}
