#!/usr/bin/env node
/**
 * Standalone dedupe + fee mapping for RCLD Islampur.
 *
 * 1. Dedupes students by normalized St_Code (never touching photo / ID card data)
 * 2. Ensures 1 StudentMaster + 1 StudentEnrollment per canonical student
 * 3. Maps every fee row from the admission workbooks strictly by normalizedStCode
 * 4. Recalculates fee totals deterministically and syncs all three collections
 * 5. Prints a proof summary
 *
 * Usage:
 *   node scripts/dedup-and-map-fees.mjs [file1.xlsx] [file2.xlsx]
 */
import "dotenv/config";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setServers } from "node:dns";
import mongoose from "mongoose";
import XLSX from "xlsx";

/* ------------------------------------------------------------------ */
/* St_Code extraction — identical to the live import route             */
/* ------------------------------------------------------------------ */
function extractNormalizedStCode(rawCode, rawName = "") {
  let s = String(rawCode ?? "")
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\uFEFF\u00A0\s]+/g, "")
    .trim()
    .replace(/\.0+$/, "");
  if (/^\d+$/.test(s)) return s.replace(/^0+(?=\d)/, "");
  // Recovers broken Excel RIGHT() cells like "_8061", "RMA_5", "DAR_3", "TA_06", "6\n500"
  const m1 = String(rawName ?? "").normalize("NFKC").trim().match(/_(\d+)(?:\s|$)/);
  if (m1) return m1[1].replace(/^0+(?=\d)/, "");
  const m2 = String(rawCode ?? "").match(/_(\d+)/);
  if (m2) return m2[1].replace(/^0+(?=\d)/, "");
  return "";
}

// Documented broken-cell recovery: Excel RIGHT() cells such as "6\r\n500" collapse to
// "6500" after whitespace stripping, so the real code must come from the name suffix.
function extractStudentCode(rawCode, rawName = "") {
  const raw = String(rawCode ?? "");
  if (/\s/.test(raw.trim())) {
    const fromName = String(rawName ?? "").normalize("NFKC").trim().match(/_([0-9]+)(?:\s|$)/);
    if (fromName) return fromName[1].replace(/^0+(?=\d)/, "");
  }
  return extractNormalizedStCode(rawCode, rawName);
}

function normalizeMrNo(value) {
  return String(value ?? "")
    .trim()
    .replace(/\.0+$/, "")
    .replace(/[^a-zA-Z0-9]/g, "")
    .toUpperCase();
}

function financialYearFrom(date) {
  const year = new Date(date).getUTCFullYear();
  const month = new Date(date).getUTCMonth() + 1;
  return month >= 4 ? `${year}-${year + 1}` : `${year - 1}-${year}`;
}

/* ------------------------------------------------------------------ */
/* Course fee rules (port of src/lib/student-import/course-fee-rules.ts) */
/* ------------------------------------------------------------------ */
const STANDARD_COURSE_TOTALS = {
  CCA: 2500, DCA: 4500, ADCA: 6000, CCC: 5000, CAO: 5500,
  DWPD: 12000, DOM: 9000, DCST: 14000, DCAP: 16500, DHNT: 20900, KIDS: 24600
};

const FEE_RULES = {
  "SM-I": { admissionFee: 500, installmentCount: 6, installmentAmount: 500 },
  "SM-II": { admissionFee: 500, installmentCount: 6, installmentAmount: 500 },
  "SM-III": { admissionFee: 600, installmentCount: 6, installmentAmount: 500 },
  "SM-IV": { admissionFee: 600, installmentCount: 6, installmentAmount: 500 },
  "SM-V": { admissionFee: 700, installmentCount: 6, installmentAmount: 500 },
  "SM-VI": { admissionFee: 700, installmentCount: 6, installmentAmount: 500 },
  ROBOTICS: { admissionFee: 1000, installmentCount: 12, installmentAmount: 1000 },
  "DOM-III": { admissionFee: 0, installmentCount: 15, installmentAmount: 600 },
  "DOM-V": { admissionFee: 0, installmentCount: 15, installmentAmount: 600 },
  "DOM-VI": { admissionFee: 0, installmentCount: 15, installmentAmount: 600 },
  "DOM-VII": { admissionFee: 0, installmentCount: 15, installmentAmount: 600 },
  "DOM-VIII": { admissionFee: 0, installmentCount: 15, installmentAmount: 600 },
  "DOM-IX": { admissionFee: 0, installmentCount: 15, installmentAmount: 600 }
};

const normalizeLabel = (value) =>
  String(value ?? "").trim().toUpperCase().replace(/\s+/g, " ").replace(/_/g, "-");

function resolveCourseFeeConfig(label) {
  const normalized = normalizeLabel(label);
  const configured = STANDARD_COURSE_TOTALS[normalized] ?? STANDARD_COURSE_TOTALS[normalized.replace(/-.*$/, "")] ?? 0;
  let rule = FEE_RULES[normalized] ?? null;
  if (!rule) {
    const sm = normalized.match(/^SM[\s-]*(I{1,3}|IV|V|VI)$/);
    if (sm) rule = FEE_RULES[`SM-${sm[1]}`] ?? null;
    const dom = normalized.match(/^DOM[\s-]*(III|V|VI|VII|VIII|IX)\b/);
    if (!rule && dom) rule = FEE_RULES[`DOM-${dom[1]}`] ?? null;
    if (!rule && /^DOM\b/.test(normalized)) rule = FEE_RULES["DOM-III"];
    if (!rule && normalized.includes("ROBOT")) rule = FEE_RULES.ROBOTICS;
  }
  if (!rule) {
    return { code: normalized || "UNKNOWN", admissionFee: 0, installmentCount: 0, installmentAmount: 0, totalFee: configured };
  }
  const scheduled = rule.admissionFee + rule.installmentCount * rule.installmentAmount;
  return {
    code: normalized,
    admissionFee: rule.admissionFee,
    installmentCount: rule.installmentCount,
    installmentAmount: rule.installmentAmount,
    totalFee: configured > 0 ? configured : scheduled
  };
}

/* ------------------------------------------------------------------ */
/* Installment scheduling + FIFO allocation (port of fee-allocation.ts) */
/* ------------------------------------------------------------------ */
const MONTHS = ["January", "February", "March", "April", "May", "June", "July",
  "August", "September", "October", "November", "December"];

function toDateSafe(value) {
  if (!value) return null;
  const date = value instanceof Date ? new Date(value) : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function addMonths(base, months) {
  const next = new Date(base.getTime());
  next.setUTCMonth(next.getUTCMonth() + months);
  return next;
}

function buildInstallments({ totalFee, admissionFee = 0, installmentCount = 0, installmentAmount = 0, admissionDate }) {
  const total = Math.max(0, Number(totalFee) || 0);
  const admission = Math.max(0, Number(admissionFee) || 0);
  const count = Math.max(0, Math.floor(Number(installmentCount) || 0));
  const monthly = Math.max(0, Number(installmentAmount) || 0);
  const start = toDateSafe(admissionDate) ?? new Date();
  const startMonth = start.getUTCMonth();
  const schedule = [];
  let index = 0;

  if (admission > 0) {
    schedule.push({ index: index++, label: "Admission Fee", monthIndex: startMonth, amount: admission, dueDate: start, paid: 0, balance: admission, status: "Pending", isAdmission: true });
  }
  for (let position = 0; position < count; position += 1) {
    schedule.push({
      index: index++,
      label: `Installment ${position + 1} · ${MONTHS[(startMonth + position) % 12]}`,
      monthIndex: (startMonth + position) % 12,
      amount: monthly,
      dueDate: addMonths(start, position + 1),
      paid: 0,
      balance: monthly,
      status: "Pending",
      isAdmission: false
    });
  }
  if (!schedule.length && total > 0) {
    return [{ index: 0, label: "Course Fee", monthIndex: startMonth, amount: total, dueDate: start, paid: 0, balance: total, status: "Pending", isAdmission: false }];
  }
  const scheduled = schedule.reduce((sum, item) => sum + item.amount, 0);
  const remainder = Math.round((total - scheduled) * 100) / 100;
  if (remainder > 0.5) {
    schedule.push({ index: index++, label: "Balance / Course Fee", monthIndex: startMonth, amount: remainder, dueDate: null, paid: 0, balance: remainder, status: "Pending", isAdmission: false });
  } else if (remainder < -0.5) {
    let excess = Math.abs(remainder);
    for (let position = schedule.length - 1; position >= 0 && excess > 0.5; position -= 1) {
      const item = schedule[position];
      const reduction = Math.min(item.amount, excess);
      item.amount = Math.round((item.amount - reduction) * 100) / 100;
      item.balance = item.amount;
      excess = Math.round((excess - reduction) * 100) / 100;
      if (item.amount <= 0.5) schedule.splice(position, 1);
    }
    schedule.forEach((item, position) => { item.index = position; });
  }
  return schedule;
}

function allocatePaymentsFIFO(installments, payments) {
  const working = installments.map((item) => ({ ...item, paid: 0, balance: item.amount, status: "Pending" }));
  const sorted = [...payments].sort((a, b) => {
    const da = toDateSafe(a.paymentDate)?.getTime() ?? 0;
    const db = toDateSafe(b.paymentDate)?.getTime() ?? 0;
    return da - db;
  });
  let cursor = 0;
  let unallocated = 0;
  for (const payment of sorted) {
    let remaining = Math.max(0, Number(payment.amount) || 0);
    while (remaining > 0.5 && cursor < working.length) {
      const item = working[cursor];
      const room = item.amount - item.paid;
      if (room <= 0.5) { cursor += 1; continue; }
      const applied = Math.min(room, remaining);
      item.paid += applied;
      remaining -= applied;
      if (item.paid >= item.amount - 0.5) cursor += 1;
    }
    if (remaining > 0.5) unallocated += remaining;
  }
  for (const item of working) {
    item.paid = Math.round(item.paid * 100) / 100;
    item.balance = Math.round(Math.max(0, item.amount - item.paid) * 100) / 100;
    item.status = item.amount <= 0 ? (item.paid > 0 ? "Paid" : "Pending") : item.paid >= item.amount - 0.5 ? "Paid" : item.paid > 0.5 ? "Partial" : "Pending";
  }
  return { installments: working, unallocated: Math.round(unallocated * 100) / 100 };
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */
const PROTECTED_FIELDS = ["photoUrl", "photoPublicId", "photoVersion", "hasPhoto", "idCardNo", "idCardNumber", "idCardSerial", "isIdDownloaded", "isDownloaded", "idIssuedAt", "lastDownloadedAt", "batchId"];

const isEmptyValue = (value) => {
  if (value === null || value === undefined) return true;
  if (value instanceof Date) return Number.isNaN(value.getTime());
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "object") return Object.keys(value).length === 0;
  if (typeof value === "boolean") return value === false;
  if (typeof value === "number") return value === 0;
  return String(value).trim() === "";
};

const hasProtectedData = (doc, field) => {
  const value = doc[field];
  if (value === null || value === undefined) return false;
  if (typeof value === "boolean") return value === true;
  if (typeof value === "number") return value > 0;
  return String(value).trim() !== "";
};

function completenessScore(doc) {
  let score = 0;
  if (hasProtectedData(doc, "photoUrl")) score += 10;
  if (hasProtectedData(doc, "idCardNo") || hasProtectedData(doc, "idCardNumber")) score += 10;
  if (!isEmptyValue(doc.courseCode) || !isEmptyValue(doc.course)) score += 5;
  if (!isEmptyValue(doc.address) || !isEmptyValue(doc.presentAddress)) score += 3;
  if (!isEmptyValue(doc.mobileNumber) || !isEmptyValue(doc.primaryPhone)) score += 2;
  return score;
}

function createdAtMs(doc) {
  const value = doc.createdAt instanceof Date ? doc.createdAt : new Date(doc.createdAt ?? 0);
  return Number.isNaN(value.getTime()) ? Number.MAX_SAFE_INTEGER : value.getTime();
}

async function bulkInChunks(collection, operations, size = 1000) {
  let inserted = 0;
  let updated = 0;
  let upserted = 0;
  for (let index = 0; index < operations.length; index += size) {
    const chunk = operations.slice(index, index + size);
    const result = await collection.bulkWrite(chunk, { ordered: false });
    inserted += result.insertedCount ?? 0;
    updated += result.modifiedCount ?? 0;
    upserted += result.upsertedCount ?? 0;
  }
  return { inserted, updated, upserted };
}

/* ------------------------------------------------------------------ */
/* Workbook discovery                                                  */
/* ------------------------------------------------------------------ */
const WORKBOOK_NAMES = [
  "Admission List 01.04.2025 TO 17.11.2026_2.xlsx",
  "Admission List 01.04.2025 TO 17.11.2026.xlsx",
  "Admission list 18-11-26 to 30-11-26_3.xlsx",
  "Admission list 18-11-26 to 30-11-26.xlsx"
];

function candidateDirectories() {
  const cwd = process.cwd();
  return [...new Set([
    cwd,
    path.join(cwd, "uploads"),
    path.join(os.homedir(), "Downloads"),
    path.join(os.homedir(), "Desktop"),
    path.join(os.homedir(), "OneDrive", "Desktop")
  ])];
}

function locateWorkbooks(argv) {
  if (argv.length) {
    return argv.map((file) => ({ file: path.resolve(file), name: path.basename(file) }));
  }
  const found = [];
  const seen = new Set();
  for (const directory of candidateDirectories()) {
    if (!fs.existsSync(directory)) continue;
    for (const name of WORKBOOK_NAMES) {
      const file = path.join(directory, name);
      if (!fs.existsSync(file) || seen.has(name)) continue;
      seen.add(name);
      found.push({ file, name });
    }
  }
  if (!found.length) {
    for (const directory of candidateDirectories()) {
      if (!fs.existsSync(directory)) continue;
      for (const name of fs.readdirSync(directory)) {
        if (!/^admission.*\.xlsx$/i.test(name) || /fixed|consolidated/i.test(name)) continue;
        if (seen.has(name)) continue;
        seen.add(name);
        found.push({ file: path.join(directory, name), name });
      }
    }
  }
  return found;
}

const FEE_HEADERS = ["St_Code", "Amt_Paid", "MR_No", "D_O_P"];

function parseAmount(value) {
  const amount = Number(String(value ?? "").replace(/[,₹\s]/g, ""));
  return Number.isFinite(amount) ? amount : NaN;
}

function parseDate(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value === "number" && value > 0) {
    return new Date(Date.UTC(1899, 11, 30) + Math.floor(value) * 86400000);
  }
  const text = String(value ?? "").trim();
  if (!text) return null;
  const match = text.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/);
  if (match) {
    const year = Number(match[3].length === 2 ? `20${match[3]}` : match[3]);
    const date = new Date(Date.UTC(year, Number(match[2]) - 1, Number(match[1])));
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

function readFeeRows(workbooks) {
  const rows = [];
  const fileReports = [];
  for (const workbook of workbooks) {
    const book = XLSX.readFile(workbook.file, { cellDates: true });
    let fileRows = 0;
    for (const sheetName of book.SheetNames) {
      const sheetRows = XLSX.utils.sheet_to_json(book.Sheets[sheetName], { defval: "", raw: true });
      if (!sheetRows.length) continue;
      const headers = Object.keys(sheetRows[0]);
      if (!FEE_HEADERS.every((header) => headers.includes(header))) continue;
      for (const row of sheetRows) {
        const code = extractStudentCode(row.St_Code, row.St_Name);
        const amount = parseAmount(row.Amt_Paid);
        const date = parseDate(row.D_O_P);
        if (!code || !Number.isFinite(amount) || amount <= 0 || !date) continue;
        rows.push({
          code,
          amount,
          date,
          mrNo: String(row.MR_No ?? "").trim().replace(/\.0+$/, ""),
          name: String(row.St_Name ?? "").trim(),
          fileName: workbook.name,
          sourceRow: rows.length + 2
        });
        fileRows += 1;
      }
      fileReports.push({ file: workbook.name, sheet: sheetName, feeRows: fileRows });
    }
  }
  return { rows, fileReports };
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */
async function main() {
  if (process.env.MONGODB_DNS_SERVERS) {
    setServers(process.env.MONGODB_DNS_SERVERS.split(",").map((server) => server.trim()).filter(Boolean));
  }
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 20000 });
  const db = mongoose.connection.db;
  const studentsCol = db.collection("students");
  const mastersCol = db.collection("studentmasters");
  const enrollmentsCol = db.collection("student_enrollments");
  const paymentsCol = db.collection("student_fee_payments");
  const studentFeesCol = db.collection("studentfees");

  /* ---------------- STEP 1 — dedupe students ---------------- */
  const allStudents = await studentsCol.find({}).toArray();
  const groups = new Map();
  for (const doc of allStudents) {
    const code = extractStudentCode(
      doc.stCode || doc.normalizedStCode || doc.regnNo || doc.enrollmentNo,
      doc.sourceStudentName || doc.applicantName || doc.fullName || doc.studentName
    );
    if (!code) continue;
    if (!groups.has(code)) groups.set(code, []);
    groups.get(code).push(doc);
  }

  let duplicateStudentsRemoved = 0;
  let mergedFields = 0;
  const canonicalByCode = new Map();
  const codeById = new Map();

  for (const [code, docs] of groups) {
    const ranked = [...docs].sort((a, b) => (completenessScore(b) - completenessScore(a)) || (createdAtMs(a) - createdAtMs(b)));
    const canonical = ranked[0];
    canonicalByCode.set(code, canonical);
    codeById.set(String(canonical._id), code);
    const duplicates = ranked.slice(1);
    if (!duplicates.length) continue;

    const mergedSet = {};
    const touchedCollections = { students: new Set(), enrollments: new Set(), masters: new Set() };
    for (const duplicate of duplicates) {
      for (const [field, value] of Object.entries(duplicate)) {
        if (["_id", "__v", "createdAt", "updatedAt", "identityKey", "stCode"].includes(field)) continue;
        if (isEmptyValue(value)) continue;
        const canonicalValue = mergedSet[field] ?? canonical[field];
        if (!isEmptyValue(canonicalValue)) continue;
        if (PROTECTED_FIELDS.includes(field) && hasProtectedData(duplicate, field) && !hasProtectedData(canonical, field)) {
          mergedSet[field] = value;
          mergedFields += 1;
          continue;
        }
        mergedSet[field] = value;
        mergedFields += 1;
      }
      touchedCollections.students.add(String(duplicate._id));
      void touchedCollections;
    }

    const protectedGuard = {};
    for (const field of PROTECTED_FIELDS) {
      if (hasProtectedData(canonical, field)) protectedGuard[field] = canonical[field];
    }
    const updateSet = { ...mergedSet, ...protectedGuard };
    if (Object.keys(updateSet).length) {
      await studentsCol.updateOne({ _id: canonical._id }, { $set: updateSet });
    }

    const duplicateIds = duplicates.map((doc) => doc._id);
    await Promise.all([
      studentFeesCol.updateMany({ studentId: { $in: duplicateIds } }, { $set: { studentId: canonical._id } }),
      paymentsCol.updateMany({ studentId: { $in: duplicateIds } }, { $set: { studentId: canonical._id } }),
      enrollmentsCol.updateMany({ legacyStudentId: { $in: duplicateIds } }, { $set: { legacyStudentId: canonical._id, studentId: canonical._id } }),
      enrollmentsCol.updateMany({ studentId: { $in: duplicateIds } }, { $set: { studentId: canonical._id } }),
      mastersCol.updateMany({ studentId: { $in: duplicateIds } }, { $set: { studentId: canonical._id }, $addToSet: { legacyStudentIds: { $each: duplicateIds } } }),
      mastersCol.updateMany({ legacyStudentIds: { $in: duplicateIds } }, { $addToSet: { legacyStudentIds: canonical._id } })
    ]);
    await studentsCol.deleteMany({ _id: { $in: duplicateIds } });
    duplicateStudentsRemoved += duplicates.length;
  }

  // Keep students that had no derivable code out of the map (never merged).
  for (const doc of allStudents) {
    if (!groups.has(codeById.get(String(doc._id)) ?? "")) continue;
  }

  // Normalize the String code fields on every canonical student.
  const normalizeOps = [];
  for (const doc of allStudents) {
    const code = extractStudentCode(doc.stCode || doc.normalizedStCode || doc.regnNo || doc.enrollmentNo,
      doc.sourceStudentName || doc.applicantName || doc.fullName || doc.studentName);
    if (!code) continue;
    if (doc.normalizedStCode === code && doc.regnNo === code && doc.enrollmentNo === code && doc.stCode === code && doc.studentNumber === code && doc.studentCode === code) continue;
    normalizeOps.push({
      updateOne: {
        filter: { _id: doc._id },
        update: { $set: { normalizedStCode: code, regnNo: code, enrollmentNo: code, stCode: code, currentStCode: code, studentNumber: code, studentCode: code } }
      }
    });
  }
  if (normalizeOps.length) await bulkInChunks(studentsCol, normalizeOps);

  // Unique partial index on normalizedStCode.
  const studentIndexes = await studentsCol.indexes().catch(() => []);
  for (const index of studentIndexes) {
    const fields = Object.keys(index.key ?? {});
    if (fields.length === 1 && fields[0] === "normalizedStCode" && index.unique !== true) {
      await studentsCol.dropIndex(index.name).catch(() => {});
    }
  }
  await studentsCol.createIndex(
    { normalizedStCode: 1 },
    { name: "student_normalized_code_unique", unique: true, partialFilterExpression: { normalizedStCode: { $type: "string", $gt: "" } } }
  ).catch(async (error) => {
    console.warn("WARN normalizedStCode unique index:", error.message);
  });

  const canonicalStudents = await studentsCol.find({ normalizedStCode: { $type: "string", $gt: "" } })
    .project({ _id: 1, stCode: 1, normalizedStCode: 1, fullName: 1, studentName: 1, cleanName: 1, fatherName: 1, course: 1, courseCode: 1, courseName: 1, admissionDate: 1, dateOfAdmission: 1, totalFee: 1, fee: 1, photoUrl: 1, hasPhoto: 1, idCardNo: 1, identityKey: 1 })
    .toArray();
  const studentByCode = new Map();
  for (const student of canonicalStudents) {
    const code = String(student.normalizedStCode);
    studentByCode.set(code, { ...student, code });
  }

  /* ---------------- STEP 2 — one master + one enrollment ---------------- */
  let mastersCreated = 0;
  let mastersMerged = 0;
  let enrollmentsCreated = 0;
  let enrollmentsMerged = 0;

  const codes = [...studentByCode.keys()];
  const existingMasters = codes.length
    ? await mastersCol.find({ $or: [{ currentStCode: { $in: codes } }, { primaryStCode: { $in: codes } }, { allRegistrationCodes: { $in: codes } }] }).toArray()
    : [];
  const mastersByCode = new Map();
  for (const master of existingMasters) {
    const masterCode = extractNormalizedStCode(master.currentStCode || master.primaryStCode || "", master.fullName);
    if (!masterCode) continue;
    if (!mastersByCode.has(masterCode)) mastersByCode.set(masterCode, []);
    mastersByCode.get(masterCode).push(master);
  }

  const masterOps = [];
  for (const [code, student] of studentByCode) {
    const candidates = mastersByCode.get(code) ?? [];
    const ranked = [...candidates].sort((a, b) => (completenessScore(b) - completenessScore(a)) || (createdAtMs(a) - createdAtMs(b)));
    const canonical = ranked[0];
    if (!canonical) {
      masterOps.push({
        updateOne: {
          filter: { identityKey: `stcode:${code}` },
          update: {
            $set: {
              fullName: student.fullName || student.studentName || student.cleanName || code,
              fatherName: student.fatherName || "",
              identityKey: `stcode:${code}`,
              primaryStCode: code,
              currentStCode: code,
              currentAdmissionDate: student.admissionDate || student.dateOfAdmission || null,
              studentId: student._id,
              normalizedStCodes: [code],
              legacyStudentIds: [student._id],
              updatedAt: new Date()
            },
            $setOnInsert: { photoUrl: "", hasPhoto: false, photoVersion: 0, previousCodes: [], allRegistrationCodes: [code], enrollments: [], createdAt: new Date() }
          },
          upsert: true
        }
      });
      mastersCreated += 1;
      continue;
    }
    const keep = { ...canonical };
    const duplicates = ranked.slice(1);
    for (const duplicate of duplicates) {
      for (const [field, value] of Object.entries(duplicate)) {
        if (["_id", "__v", "createdAt", "updatedAt", "identityKey"].includes(field)) continue;
        if (isEmptyValue(value)) continue;
        if (!isEmptyValue(keep[field])) continue;
        keep[field] = value;
      }
    }
    const protectedGuard = {};
    for (const field of PROTECTED_FIELDS) if (hasProtectedData(canonical, field)) protectedGuard[field] = canonical[field];
    masterOps.push({
      updateOne: {
        filter: { _id: canonical._id },
        update: {
          $set: {
            ...Object.fromEntries(Object.entries(keep).filter(([field]) => !["_id", "__v"].includes(field))),
            ...protectedGuard,
            primaryStCode: code,
            currentStCode: code,
            studentId: canonical.studentId || student._id,
            normalizedStCodes: [code],
            legacyStudentIds: [...new Set([...(canonical.legacyStudentIds ?? []).map(String), ...duplicates.map((doc) => String(doc._id)), String(student._id)])],
            updatedAt: new Date()
          }
        }
      }
    });
    if (duplicates.length) {
      await mastersCol.deleteMany({ _id: { $in: duplicates.map((doc) => doc._id) } });
      mastersMerged += duplicates.length;
    }
  }
  if (masterOps.length) await bulkInChunks(mastersCol, masterOps);

  const existingEnrollments = codes.length
    ? await enrollmentsCol.find({ $or: [{ stCode: { $in: codes } }, { normalizedStCode: { $in: codes } }] }).toArray()
    : [];
  const enrollmentsByCode = new Map();
  for (const enrollment of existingEnrollments) {
    const code = extractNormalizedStCode(enrollment.stCode || enrollment.normalizedStCode, enrollment.normalizedFullName);
    if (!code) continue;
    if (!enrollmentsByCode.has(code)) enrollmentsByCode.set(code, []);
    enrollmentsByCode.get(code).push(enrollment);
  }

  const mastersByStudentCode = new Map();
  for (const master of await mastersCol.find({ currentStCode: { $in: codes } }).project({ _id: 1, currentStCode: 1 }).toArray()) {
    mastersByStudentCode.set(String(master.currentStCode), master._id);
  }

  const enrollmentOps = [];
  for (const [code, student] of studentByCode) {
    const candidates = enrollmentsByCode.get(code) ?? [];
    const real = candidates.filter((item) => String(item.status ?? "").toUpperCase() !== "LEGACY" && !/LEGACY|PRE-2025/i.test(String(item.course ?? "")));
    const pool = real.length ? real : candidates;
    const ranked = [...pool].sort((a, b) => (completenessScore(b) - completenessScore(a)) || (createdAtMs(a) - createdAtMs(b)));
    const canonical = ranked[0];
    const duplicates = ranked.slice(1);
    const courseLabel = String(student.courseCode || student.course || canonical?.courseCode || canonical?.course || canonical?.course || "");
    const feeConfig = resolveCourseFeeConfig(courseLabel);
    const masterId = mastersByStudentCode.get(code) ?? canonical?.masterId ?? null;
    const baseSet = {
      stCode: code,
      normalizedStCode: code,
      studentId: student._id,
      masterId,
      legacyStudentId: student._id,
      course: courseLabel || canonical?.course || "UNKNOWN",
      courseCode: courseLabel || canonical?.courseCode || "",
      normalizedFullName: canonical?.normalizedFullName || student.fullName || "",
      feeConfig,
      status: canonical?.status && String(canonical.status).toUpperCase() !== "LEGACY" ? canonical.status : "ACTIVE",
      source: canonical?.source || "IMPORT",
      updatedAt: new Date()
    };
    for (const field of PROTECTED_FIELDS) if (canonical && hasProtectedData(canonical, field)) baseSet[field] = canonical[field];

    if (!canonical) {
      enrollmentOps.push({
        updateOne: {
          filter: { stCode: code },
          update: {
            $set: {
              ...baseSet,
              courseCategory: courseLabel.replace(/-.*$/, "") || "GENERAL",
              semesterLabel: courseLabel,
              admissionDate: student.admissionDate || student.dateOfAdmission || null,
              installments: [],
              summary: { totalFee: feeConfig.totalFee, totalDue: feeConfig.totalFee, totalPaid: 0, balanceDue: feeConfig.totalFee, feeStatus: "Not Paid" }
            },
            $setOnInsert: { createdAt: new Date() }
          },
          upsert: true
        }
      });
      enrollmentsCreated += 1;
      continue;
    }

    enrollmentOps.push({
      updateOne: {
        filter: { _id: canonical._id },
        update: { $set: baseSet }
      }
    });
    if (duplicates.length) {
      await paymentsCol.updateMany({ enrollmentId: { $in: duplicates.map((doc) => doc._id) } }, { $set: { enrollmentId: canonical._id } });
      await enrollmentsCol.deleteMany({ _id: { $in: duplicates.map((doc) => doc._id) } });
      enrollmentsMerged += duplicates.length;
    }
  }
  if (enrollmentOps.length) await bulkInChunks(enrollmentsCol, enrollmentOps);

  /* ---------------- STEP 3 — fees ---------------- */
  const workbooks = locateWorkbooks(process.argv.slice(2));
  if (!workbooks.length) throw new Error("No admission workbooks found. Pass paths as arguments.");
  console.log(`Workbooks: ${workbooks.map((item) => item.name).join(" | ")}`);
  const { rows: feeRows, fileReports } = readFeeRows(workbooks);
  for (const report of fileReports) console.log(`  ${report.file} :: ${report.sheet} -> ${report.feeRows} fee rows`);

  const paymentsByKey = new Map();
  let duplicateFeeRows = 0;
  const unmappedCodes = new Map();
  let skippedNoStudent = 0;

  for (const row of feeRows) {
    const normalizedMrNo = normalizeMrNo(row.mrNo);
    const financialYear = financialYearFrom(row.date);
    const key = `${row.code}|${normalizedMrNo}|${financialYear}`;
    if (paymentsByKey.has(key)) { duplicateFeeRows += 1; continue; }
    const student = studentByCode.get(row.code);
    if (!student) {
      skippedNoStudent += 1;
      unmappedCodes.set(row.code, (unmappedCodes.get(row.code) ?? 0) + 1);
      continue;
    }
    paymentsByKey.set(key, {
      stCode: row.code,
      normalizedStCode: row.code,
      mrNo: row.mrNo,
      normalizedMrNo,
      normalizedPaymentKey: key,
      financialYear,
      paymentDate: row.date,
      amountPaid: Math.round(row.amount * 100) / 100,
      studentId: student._id,
      studentNameClean: student.fullName || student.studentName || "",
      rawStudentName: row.name,
      course: String(student.courseCode || student.course || ""),
      isMappedToStudent: true,
      feeBucket: "COURSE_FEE",
      source: "EXCEL_IMPORT",
      sourceFile: row.fileName,
      sourceRow: row.sourceRow,
      items: [{ purpose: "Installment", amount: Math.round(row.amount * 100) / 100, feeBucket: "COURSE_FEE" }],
      breakup: { admissionFee: 0, installment: Math.round(row.amount * 100) / 100, courseFee: 0, registrationFee: 0, idCardFee: 0, lateCharge: 0, labCharge: 0, lateFine: 0, other: 0 }
    });
  }

  // Drop legacy unique indexes on mrNo / receipt keys (MR numbers reset every FY).
  const paymentIndexes = await paymentsCol.indexes().catch(() => []);
  for (const index of paymentIndexes) {
    const fields = Object.keys(index.key ?? {});
    if (index.unique && fields.some((field) => field === "mrNo" || field === "normalizedMrNo") && !fields.includes("normalizedPaymentKey")) {
      await paymentsCol.dropIndex(index.name).catch(() => {});
    }
  }

  // Remove existing duplicate payments sharing a normalizedPaymentKey.
  const duplicateKeys = await paymentsCol.aggregate([
    { $match: { normalizedPaymentKey: { $type: "string", $gt: "" } } },
    { $group: { _id: "$normalizedPaymentKey", ids: { $push: "$_id" }, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } }
  ]).toArray();
  let duplicatePaymentsRemoved = 0;
  for (const group of duplicateKeys) {
    const removable = group.ids.slice(1);
    await paymentsCol.deleteMany({ _id: { $in: removable } });
    duplicatePaymentsRemoved += removable.length;
  }
  await paymentsCol.createIndex(
    { normalizedPaymentKey: 1 },
    { name: "fee_payment_normalized_key_unique", unique: true, partialFilterExpression: { normalizedPaymentKey: { $type: "string", $gt: "" } } }
  ).catch((error) => console.warn("WARN normalizedPaymentKey unique index:", error.message));

  const paymentOps = [...paymentsByKey.values()].map((row) => ({
    updateOne: {
      filter: { normalizedPaymentKey: row.normalizedPaymentKey },
      update: { $set: row },
      upsert: true
    }
  }));
  const paymentResult = paymentOps.length ? await bulkInChunks(paymentsCol, paymentOps) : { inserted: 0, updated: 0, upserted: 0 };

  // Remove stale payments that came from these same workbooks but no longer map to a student.
  const staleFileNames = [...new Set(feeRows.map((row) => row.fileName))];
  const staleResult = await paymentsCol.deleteMany({
    sourceFile: { $in: staleFileNames },
    normalizedPaymentKey: { $nin: [...paymentsByKey.keys()] }
  });
  const stalePaymentsRemoved = staleResult.deletedCount ?? 0;

  /* ---------------- STEP 4 — recalculate + sync ---------------- */
  const paymentGroups = await paymentsCol.aggregate([
    { $match: { studentId: { $ne: null } } },
    {
      $group: {
        _id: "$studentId",
        totalPaid: { $sum: "$amountPaid" },
        count: { $sum: 1 },
        last: { $max: "$paymentDate" }
      }
    }
  ]).toArray();
  const groupByStudent = new Map(paymentGroups.map((group) => [String(group._id), group]));

  const paymentsByStudent = new Map();
  for (const payment of await paymentsCol.find({ studentId: { $ne: null } }).project({ studentId: 1, amountPaid: 1, paymentDate: 1 }).toArray()) {
    const id = String(payment.studentId);
    if (!paymentsByStudent.has(id)) paymentsByStudent.set(id, []);
    paymentsByStudent.get(id).push(payment);
  }

  // Manual course-fee payments recorded in StudentFee (deduped by receipt key).
  const manualFees = await studentFeesCol.find({}).toArray();
  const manualByStudent = new Map();
  for (const manual of manualFees) {
    const receipts = new Map();
    for (const payment of manual.payments ?? []) {
      const key = `${payment.receiptNo || payment.normalizedMrNo || ""}|${payment.paymentDate ? new Date(payment.paymentDate).toISOString() : ""}|${payment.totalAmount ?? 0}`;
      if (receipts.has(key)) continue;
      receipts.set(key, payment);
    }
    if (!receipts.size) continue;
    let total = 0;
    for (const payment of receipts.values()) total += Number(payment.totalAmount ?? 0);
    manualByStudent.set(String(manual.studentId), { total, count: receipts.size, receipts: [...receipts.values()] });
  }

  const studentOps = [];
  const enrollmentSyncOps = [];
  const masterSyncOps = [];

  const enrollmentIdByCode = new Map();
  for (const enrollment of await enrollmentsCol.find({ stCode: { $in: codes } }).project({ _id: 1, stCode: 1, admissionDate: 1 }).toArray()) {
    if (!enrollmentIdByCode.has(String(enrollment.stCode))) enrollmentIdByCode.set(String(enrollment.stCode), enrollment);
  }

  for (const [code, student] of studentByCode) {
    const group = groupByStudent.get(String(student._id));
    const manual = manualByStudent.get(String(student._id));
    const totalPaid = Math.round(((group?.totalPaid ?? 0) + (manual?.total ?? 0)) * 100) / 100;
    const feePaymentsCount = (group?.count ?? 0) + (manual?.count ?? 0);
    const lastPaymentDate = group?.last ?? (manual?.receipts?.length
      ? manual.receipts.reduce((latest, payment) => {
        const date = toDateSafe(payment.paymentDate);
        return date && (!latest || date > latest) ? date : latest;
      }, null)
      : null);

    const courseLabel = String(student.courseCode || student.course || "");
    const config = resolveCourseFeeConfig(courseLabel);
    const configuredTotal = Number(student.totalFee ?? 0) || Number(student.fee ?? 0);
    const totalFee = config.totalFee > 0 ? config.totalFee : configuredTotal;
    const balanceDue = Math.max(0, Math.round((totalFee - totalPaid) * 100) / 100);
    const feeStatus = totalFee > 0 && balanceDue === 0 ? "Paid" : totalPaid > 0 ? "Partial" : "Not Paid";
    const hasFeesMapped = feePaymentsCount > 0;

    const schedule = buildInstallments({
      totalFee,
      admissionFee: config.admissionFee,
      installmentCount: config.installmentCount,
      installmentAmount: config.installmentAmount,
      admissionDate: student.admissionDate || student.dateOfAdmission || new Date()
    });
    const paymentInputs = (paymentsByStudent.get(String(student._id)) ?? []).map((payment) => ({ amount: payment.amountPaid, paymentDate: payment.paymentDate, purpose: "Installment" }));
    for (const payment of manual?.receipts ?? []) {
      const amount = Number(payment.totalAmount ?? 0);
      if (amount > 0) paymentInputs.push({ amount, paymentDate: payment.paymentDate, purpose: "Course Fee" });
    }
    const allocated = allocatePaymentsFIFO(schedule, paymentInputs);

    studentOps.push({
      updateOne: {
        filter: { _id: student._id },
        update: {
          $set: {
            totalFee,
            totalPaid,
            totalFeesPaid: totalPaid,
            dueAmount: balanceDue,
            feePaymentsCount,
            hasFeesMapped,
            lastPaymentDate,
            feeStatus,
            dataIssues: hasFeesMapped ? [] : ["NO_FEES_MAPPED"]
          }
        }
      }
    });

    const enrollment = enrollmentIdByCode.get(code);
    if (enrollment) {
      enrollmentSyncOps.push({
        updateOne: {
          filter: { _id: enrollment._id },
          update: {
            $set: {
              installments: allocated.installments,
              summary: {
                totalFee,
                totalDue: totalFee,
                totalPaid,
                balanceDue,
                feeStatus,
                totalFeePaise: Math.round(totalFee * 100),
                totalPaidPaise: Math.round(totalPaid * 100),
                dueAmountPaise: Math.round(balanceDue * 100)
              },
              updatedAt: new Date()
            }
          }
        }
      });
    }

    masterSyncOps.push({
      updateOne: {
        filter: { currentStCode: code },
        update: {
          $set: {
            feeSummary: { totalFee, totalPaid, balanceDue, feeStatus, updatedAt: new Date() },
            studentId: student._id,
            updatedAt: new Date()
          }
        }
      }
    });
  }

  if (studentOps.length) await bulkInChunks(studentsCol, studentOps);
  if (enrollmentSyncOps.length) await bulkInChunks(enrollmentsCol, enrollmentSyncOps);
  if (masterSyncOps.length) await bulkInChunks(mastersCol, masterSyncOps);

  /* ---------------- STEP 5 — proof ---------------- */
  const remainingCodeDupes = await studentsCol.aggregate([
    { $match: { normalizedStCode: { $type: "string", $gt: "" } } },
    { $group: { _id: "$normalizedStCode", count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $count: "n" }
  ]).toArray();
  const remainingKeyDupes = await paymentsCol.aggregate([
    { $match: { normalizedPaymentKey: { $type: "string", $gt: "" } } },
    { $group: { _id: "$normalizedPaymentKey", count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $count: "n" }
  ]).toArray();
  const finalStudents = await studentsCol.countDocuments({});
  const mappedPayments = await paymentsCol.countDocuments({ isMappedToStudent: true });
  const mappedAmountRows = await paymentsCol.aggregate([
    { $match: { isMappedToStudent: true } },
    { $group: { _id: null, total: { $sum: "$amountPaid" } } }
  ]).toArray();
  const mappedAmount = mappedAmountRows[0]?.total ?? 0;
  const studentsWithFeesDb = await studentsCol.countDocuments({ hasFeesMapped: true });

  const spot18999 = await studentsCol.findOne({ normalizedStCode: "18999" });
  const spot18999Payments = await paymentsCol.find({ normalizedStCode: "18999" }).sort({ paymentDate: 1 }).toArray();
  const spot19056 = await paymentsCol.findOne({ normalizedStCode: "19056" });
  const spot21661 = await studentsCol.findOne({ normalizedStCode: "21661" });

  console.log("");
  console.log(`Duplicate students removed: ${duplicateStudentsRemoved} | Remaining duplicate normalizedStCode in students: ${remainingCodeDupes[0]?.n ?? 0}`);
  console.log(`Final unique students in DB: ${finalStudents}`);
  console.log(`Total payments upserted/matched to DB students: ${mappedPayments} | Total ₹ mapped: ${mappedAmount}`);
  console.log(`Students with hasFeesMapped: true: ${studentsWithFeesDb}`);
  console.log(`Remaining duplicate normalizedPaymentKey in student_fee_payments: ${remainingKeyDupes[0]?.n ?? 0}`);
  console.log("");
  console.log(`Masters created: ${mastersCreated} | masters merged/removed: ${mastersMerged}`);
  console.log(`Enrollments created: ${enrollmentsCreated} | enrollments merged/removed: ${enrollmentsMerged}`);
  console.log(`Fee rows read: ${feeRows.length} | duplicate fee rows collapsed: ${duplicateFeeRows} | rows for unknown students skipped: ${skippedNoStudent}`);
  console.log(`Payments inserted: ${paymentResult.inserted} | updated: ${paymentResult.updated} | upserted: ${paymentResult.upserted}`);
  console.log(`Old duplicate payments removed: ${duplicatePaymentsRemoved} | stale workbook payments removed: ${stalePaymentsRemoved} | merged student fields: ${mergedFields}`);
  if (unmappedCodes.size) {
    console.log(`Unmatched codes (not in students collection): ${unmappedCodes.size} codes / ${[...unmappedCodes.values()].reduce((a, b) => a + b, 0)} rows`);
    console.log(`  sample: ${[...unmappedCodes.entries()].slice(0, 15).map(([code, count]) => `${code}(${count})`).join(", ")}`);
  }
  console.log("");
  console.log(`Spot-check 18999 (ZUNNOORAIN): Student docs = ${spot18999 ? await studentsCol.countDocuments({ normalizedStCode: "18999" }) : 0}, Course = ${spot18999?.course ?? "MISSING"}, Payments = ${spot18999Payments.length} (${spot18999Payments.map((payment) => payment.mrNo).join(",")}), totalPaid = ${spot18999?.totalPaid ?? 0}`);
  console.log(`Spot-check 19056 (PRITHWIRAJ BANERJEE): ${spot19056 ? `mapped MR ${spot19056.mrNo} ₹${spot19056.amountPaid}` : "NO PAYMENT MAPPED"}`);
  console.log(`Spot-check 21661 (AYUSH DUTTA): photoUrl=${spot21661?.photoUrl ? "present" : "empty"}, idCardNo=${spot21661?.idCardNo || "empty"}, hasPhoto=${spot21661?.hasPhoto}`);

  await mongoose.disconnect();
}

main().catch(async (error) => {
  console.error(error);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
