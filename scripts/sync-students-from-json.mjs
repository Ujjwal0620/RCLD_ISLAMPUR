#!/usr/bin/env node
/**
 * Safe, non-destructive student sync.
 *
 * Reads the raw MongoDB export directly from disk and merges it into the live
 * `students` collection. It never drops/deletes documents, never touches other
 * business collections (except the ID card counter), and never writes fee or
 * payment fields. Existing non-empty values are never replaced by empty JSON
 * values. ID card numbers already present in the live DB are never overwritten.
 *
 * Usage:
 *   node scripts/sync-students-from-json.mjs --dry-run
 *   node scripts/sync-students-from-json.mjs --live
 *
 * `--live` is required before anything is written. Without it the script runs
 * as a dry run.
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { promises as dns, setServers } from "node:dns";
import mongoose from "mongoose";
import { EJSON } from "bson";

const SOURCE_FILE = path.resolve(
  process.cwd(),
  process.env.STUDENT_SYNC_FILE || "public/rcld_islampur.students.json"
);
const BACKUP_DIR = path.resolve(process.cwd(), "backups");
const STUDENTS_COLLECTION = "students";
const COUNTER_COLLECTION = "id_card_counters";
const COUNTER_ID = "student_id_card";
const DEFAULT_AEC_CODE = "RCLD/ISL-001";
const CURRENT_YEAR = new Date().getUTCFullYear();
const BATCH_SIZE = 250;

const argv = new Set(process.argv.slice(2));
const LIVE_WRITE = argv.has("--live");
const DRY_RUN = !LIVE_WRITE;

/* ------------------------------------------------------------------ */
/* Parsing helpers                                                     */
/* ------------------------------------------------------------------ */

function log(message = "") {
  console.log(message);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date);
}

/** Revives MongoDB Extended JSON ($oid, $date, $numberLong, ...) recursively. */
function reviveExtendedJson(value) {
  if (Array.isArray(value)) return value.map(reviveExtendedJson);
  if (!isPlainObject(value)) return value;

  if (typeof value.$oid === "string") {
    try {
      return new mongoose.Types.ObjectId(value.$oid);
    } catch {
      return value.$oid;
    }
  }

  if (Object.prototype.hasOwnProperty.call(value, "$date")) {
    const raw = value.$date;
    if (raw instanceof Date) return raw;
    if (typeof raw === "string" || typeof raw === "number") return new Date(raw);
    if (raw && typeof raw === "object" && "$numberLong" in raw) return new Date(Number(raw.$numberLong));
    return new Date(raw);
  }

  if (typeof value.$numberLong === "string") return Number(value.$numberLong);
  if (typeof value.$numberInt === "string") return Number(value.$numberInt);
  if (typeof value.$numberDouble === "string") return Number(value.$numberDouble);

  const revived = {};
  for (const [key, child] of Object.entries(value)) revived[key] = reviveExtendedJson(child);
  return revived;
}

function hasValue(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim() !== "";
  if (typeof value === "number") return Number.isFinite(value) && value !== 0;
  if (typeof value === "boolean") return value;
  if (value instanceof Date) return !Number.isNaN(value.getTime());
  if (Array.isArray(value)) return value.some(hasValue);
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

function text(value) {
  return typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "";
}

function firstText(...values) {
  for (const value of values) {
    const clean = text(value);
    if (clean) return clean;
  }
  return "";
}

function normalizeCode(value) {
  return text(value).replace(/\.0+$/, "").replace(/\s+/g, "").toUpperCase();
}

function normalizeId(value) {
  return text(value).replace(/\s+/g, "").toUpperCase();
}

/** Detects legacy Excel artefacts such as "_8061", "RMA_5" or "06". */
function isBrokenCode(value) {
  const raw = text(value);
  if (!raw) return true;
  if (/^0\d+$/.test(raw)) return true;
  return !/^[A-Za-z]+[_-]?\d+$/.test(raw) && !/^\d+$/.test(raw);
}

function serialOf(value) {
  const match = normalizeId(value).match(/(\d{1,8})$/);
  return match ? Number(match[1]) : 0;
}

function normalizeStringArray(value) {
  const list = Array.isArray(value) ? value : hasValue(value) ? [value] : [];
  return [...new Set(list.map((item) => text(item)).filter(Boolean))];
}

function twoDigitYear(year) {
  if (year >= 100) return year;
  return year <= 30 ? 2000 + year : 1900 + year;
}

/**
 * Parses MongoDB `$date` values (already revived), plain ISO strings, Excel
 * serials and day-first strings into a JS Date. Returns null for corrupt or
 * implausible year values so they are never written over live data.
 */
function parseDateValue(value) {
  if (value === null || value === undefined || value === "") return null;
  let date = null;

  if (value instanceof Date) {
    date = Number.isNaN(value.getTime()) ? null : value;
  } else {
    const raw = String(value).trim();
    if (!raw) return null;

    if (/^-?\d+(\.\d+)?$/.test(raw)) {
      const serial = Number(raw);
      if (serial > 20000 && serial < 80000) date = new Date(Math.round((serial - 25569) * 86400000));
    } else {
      const dmy = raw.match(/^(\d{1,4})[/.-](\d{1,2})[/.-](\d{1,4})$/);
      if (dmy) {
        let day = Number(dmy[1]);
        let month = Number(dmy[2]);
        let year = twoDigitYear(Number(dmy[3]));
        if (day > 31) {
          year = twoDigitYear(Number(dmy[1]));
          month = Number(dmy[2]);
          day = Number(dmy[3]);
        }
        if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
          date = new Date(Date.UTC(year, month - 1, day, 12));
        }
      }
      if (!date && /^\d{4}-\d{2}-\d{2}$/.test(raw)) date = new Date(`${raw}T12:00:00.000Z`);
      if (!date && /^\d{4}-\d{2}-\d{2}T/.test(raw)) date = new Date(raw);
      if (!date) date = new Date(raw);
    }
  }

  if (!date || Number.isNaN(date.getTime())) return null;
  const year = date.getUTCFullYear();
  if (year < 1900 || year > 2100) return null;
  return date;
}

/* ------------------------------------------------------------------ */
/* Field configuration                                                 */
/* ------------------------------------------------------------------ */

// Exactly the business fields this sync is allowed to write. Fee/payment
// fields are deliberately absent and can never be touched by this script.
const SYNC_TEXT_FIELDS = [
  "regnNo", "stCode", "enrollmentNo", "studentCode", "currentStCode", "normalizedStCode",
  "applicantName", "name", "fullName", "studentName", "cleanName",
  "fatherOrHusbandName", "fatherName",
  "courseName", "courseCode", "course", "currentCourse",
  "sex", "gender", "qualification", "formNo", "formNumber",
  "mobileNumber", "primaryPhone", "studentMobile", "alternatePhoneNumber", "guardianContactNumber", "whatsappNumber",
  "address", "presentAddress", "permanentAddress", "village", "postOffice", "policeStation", "district", "pin",
  "photoUrl", "aecCode"
];
const SYNC_ARRAY_FIELDS = ["phoneNumbers", "phones"];
const SYNC_DATE_FIELDS = ["dateOfBirth", "dob", "admissionDate", "dateOfAdmission", "currentAdmissionDate", "idIssuedAt", "lastDownloadedAt"];
const ID_FIELDS = ["idCardNumber", "idCardNo"];

const NAME_FIELDS = ["applicantName", "name", "fullName", "studentName", "cleanName"];
const FATHER_FIELDS = ["fatherOrHusbandName", "fatherName"];
const COURSE_FIELDS = ["courseName", "course", "courseCode", "currentCourse"];
const GENDER_FIELDS = ["gender", "sex"];
const FORM_FIELDS = ["formNo", "formNumber"];
const DOB_FIELDS = ["dob", "dateOfBirth"];
const ADMISSION_FIELDS = ["admissionDate", "dateOfAdmission", "currentAdmissionDate"];
const PHONE_FIELDS = ["primaryPhone", "mobileNumber", "studentMobile", "alternatePhoneNumber", "guardianContactNumber", "whatsappNumber"];
const ADDRESS_FIELDS = ["address", "presentAddress", "permanentAddress"];
const PIN_FIELDS = ["pin", "pincode", "pinCode", "permanentPin"];
const STALE_NON_BLOCKING_ISSUES = ["NO_FEES_MAPPED", "INVALID_DOB", "INVALID_GENDER"];

/**
 * Recovering key for broken legacy Excel codes. Mirrors the existing
 * extractNormalizedStCode helper: "_8061" -> 8061, "RMA_5" -> 5, "06" -> 6.
 * Codes without an underscore suffix are left untouched.
 */
function identityKey(value) {
  const raw = normalizeCode(value);
  if (!raw) return "";
  if (/^\d+$/.test(raw)) return raw.replace(/^0+(?=\d)/, "");
  const suffix = raw.match(/_([0-9]+)$/);
  if (suffix) return suffix[1].replace(/^0+(?=\d)/, "");
  return raw;
}

function codeCandidates(doc) {
  return [...new Set([
    identityKey(doc.regnNo),
    identityKey(doc.stCode),
    identityKey(doc.normalizedStCode),
    identityKey(doc.enrollmentNo),
    identityKey(doc.studentCode),
    identityKey(doc.currentStCode)
  ].filter(Boolean))];
}

function primaryKeyOf(doc) {
  return identityKey(doc.regnNo) || identityKey(doc.stCode) || identityKey(doc.enrollmentNo) ||
    identityKey(doc.normalizedStCode) || identityKey(doc.studentCode);
}

/** Merges duplicate JSON rows that share the same identity key. */
function mergeJsonRows(rows, key) {
  const ordered = [...rows].sort((a, b) => completenessScore(b) - completenessScore(a));
  const merged = { ...ordered[0] };
  for (const row of ordered.slice(1)) {
    for (const [field, value] of Object.entries(row)) {
      if (field === "_id" || field === "__v") continue;
      if (!hasValue(merged[field]) && hasValue(value)) merged[field] = value;
    }
  }
  merged.__syncKey = key;
  return merged;
}

function completenessScore(doc) {
  let score = 0;
  for (const [field, value] of Object.entries(doc)) {
    if (field === "_id" || field === "__v" || field.startsWith("$")) continue;
    if (hasValue(value)) score += 1;
  }
  return score;
}

/* ------------------------------------------------------------------ */
/* Merge logic                                                         */
/* ------------------------------------------------------------------ */

function firstMerged(values, live, fields) {
  for (const field of fields) if (hasValue(values[field])) return values[field];
  for (const field of fields) if (hasValue(live?.[field])) return live[field];
  return undefined;
}

function textOfMerged(values, live, fields) {
  return text(firstMerged(values, live, fields));
}

function setIfMissing(values, live, field, value) {
  if (hasValue(values[field]) || hasValue(live?.[field]) || !hasValue(value)) return;
  values[field] = value;
}

function buildSyncValues(json, live, context) {
  const values = {};
  const key = json.__syncKey;

  const IDENTITY_FIELDS = new Set(["regnNo", "stCode", "enrollmentNo", "studentCode", "currentStCode", "normalizedStCode"]);
  for (const field of SYNC_TEXT_FIELDS) {
    const raw = json[field];
    if (!hasValue(raw)) continue;
    const clean = text(raw);
    // Never replace a corrected live code with a broken legacy Excel code.
    if (IDENTITY_FIELDS.has(field) && live && hasValue(live[field]) && !isBrokenCode(live[field]) && isBrokenCode(clean)) continue;
    if (clean) values[field] = clean;
  }

  for (const field of SYNC_ARRAY_FIELDS) {
    const list = normalizeStringArray(json[field]);
    if (list.length) values[field] = list;
  }

  for (const field of SYNC_DATE_FIELDS) {
    if (!hasValue(json[field])) continue;
    const parsed = parseDateValue(json[field]);
    if (parsed) values[field] = parsed;
  }

  // Normalized/legacy aliases are filled only when the target is missing in
  // both the JSON row and the live document. Existing live fields are kept.
  const primarySt = textOfMerged(values, live, ["stCode", "currentStCode", "normalizedStCode", "regnNo", "studentCode"]) || key;
  const normalizedSt = textOfMerged(values, live, ["normalizedStCode", "stCode", "regnNo", "studentCode"]) || key;
  const regnNo = textOfMerged(values, live, ["regnNo", "stCode", "normalizedStCode", "enrollmentNo"]) || key;

  setIfMissing(values, live, "regnNo", regnNo);
  setIfMissing(values, live, "stCode", primarySt);
  setIfMissing(values, live, "normalizedStCode", normalizedSt);
  setIfMissing(values, live, "currentStCode", primarySt);
  setIfMissing(values, live, "enrollmentNo", regnNo);
  setIfMissing(values, live, "studentCode", regnNo);
  if (!hasValue(values.stCodeNumeric) && !hasValue(live?.stCodeNumeric)) {
    const numeric = Number(String(primarySt).replace(/[^0-9]/g, ""));
    if (Number.isFinite(numeric) && numeric > 0) values.stCodeNumeric = numeric;
  }

  const name = textOfMerged(values, live, NAME_FIELDS);
  for (const field of NAME_FIELDS) setIfMissing(values, live, field, name);

  const father = textOfMerged(values, live, FATHER_FIELDS);
  for (const field of FATHER_FIELDS) setIfMissing(values, live, field, father);

  const course = textOfMerged(values, live, COURSE_FIELDS);
  for (const field of COURSE_FIELDS) setIfMissing(values, live, field, course);

  const gender = textOfMerged(values, live, GENDER_FIELDS);
  for (const field of GENDER_FIELDS) setIfMissing(values, live, field, gender);

  const formNo = textOfMerged(values, live, FORM_FIELDS);
  for (const field of FORM_FIELDS) setIfMissing(values, live, field, formNo);

  const dob = firstMerged(values, live, DOB_FIELDS);
  for (const field of DOB_FIELDS) setIfMissing(values, live, field, dob);

  const admission = firstMerged(values, live, ADMISSION_FIELDS);
  for (const field of ADMISSION_FIELDS) setIfMissing(values, live, field, admission);

  const phone = textOfMerged(values, live, PHONE_FIELDS);
  for (const field of PHONE_FIELDS) setIfMissing(values, live, field, phone);

  const phoneUnion = [...new Set([
    ...normalizeStringArray(values.phoneNumbers),
    ...normalizeStringArray(values.phones),
    ...normalizeStringArray(live?.phoneNumbers),
    ...normalizeStringArray(live?.phones)
  ])];
  if (phoneUnion.length) {
    values.phoneNumbers = phoneUnion;
    values.phones = phoneUnion;
  }

  const address = textOfMerged(values, live, ADDRESS_FIELDS);
  for (const field of ADDRESS_FIELDS) setIfMissing(values, live, field, address);

  const pin = textOfMerged(values, live, PIN_FIELDS);
  for (const field of PIN_FIELDS) setIfMissing(values, live, field, pin);

  setIfMissing(values, live, "aecCode", DEFAULT_AEC_CODE);

  // Native driver writes bypass Mongoose defaults, so add the schema defaults
  // for brand-new students (never for existing live rows).
  if (!live && Array.isArray(json.dataIssues)) values.dataIssues = json.dataIssues;

  const finalPhotoUrl = textOfMerged(values, live, ["photoUrl"]);
  values.hasPhoto = Boolean(finalPhotoUrl);

  // ID card restoration / conflict detection.
  const jsonNumber = normalizeId(firstText(json.idCardNumber, json.idCardNo));
  const liveNumber = normalizeId(firstText(live?.idCardNumber, live?.idCardNo));

  if (jsonNumber) {
    if (liveNumber && liveNumber !== jsonNumber) {
      context.idConflicts.push({ key, live: liveNumber, json: jsonNumber, regnNo });
    } else {
      values.idCardNo = jsonNumber;
      values.idCardNumber = jsonNumber;
      values.idCardSerial = serialOf(jsonNumber);
      values.isDownloaded = true;
      values.isIdDownloaded = true;

      const issuedAt =
        parseDateValue(json.idIssuedAt) ||
        parseDateValue(json.lastDownloadedAt) ||
        parseDateValue(live?.idIssuedAt) ||
        parseDateValue(json.updatedAt) ||
        new Date();
      const downloadedAt =
        parseDateValue(json.lastDownloadedAt) ||
        parseDateValue(json.idIssuedAt) ||
        parseDateValue(live?.lastDownloadedAt) ||
        issuedAt;
      values.idIssuedAt = issuedAt;
      values.lastDownloadedAt = downloadedAt;
      context.issuedKeys.add(key);
    }
  } else if (!liveNumber) {
    values.isDownloaded = false;
    values.isIdDownloaded = false;
    context.unissuedKeys.add(key);
  }

  return values;
}

function recalculateQuality(values, live, json) {
  const finalText = (fields) => text(firstMerged(values, live, fields));
  const finalValue = (fields) => firstMerged(values, live, fields);

  const dob = finalValue(DOB_FIELDS);
  const fatherName = finalText(FATHER_FIELDS);
  const address = finalText(ADDRESS_FIELDS);
  let primaryPhone = finalText(PHONE_FIELDS);
  if (!primaryPhone) {
    const phones = normalizeStringArray(finalValue(["phoneNumbers", "phones"]));
    primaryPhone = phones[0] || "";
  }
  const qualification = finalText(["qualification"]);
  const formNo = finalText(FORM_FIELDS);
  const gender = finalText(GENDER_FIELDS);
  const photoUrl = finalText(["photoUrl"]);

  const missingFields = [];
  if (!hasValue(dob)) missingFields.push("dob");
  if (!fatherName) missingFields.push("fatherName");
  if (!address) missingFields.push("address");
  if (!primaryPhone) missingFields.push("primaryPhone");
  if (!qualification) missingFields.push("qualification");
  if (!formNo) missingFields.push("formNo");
  if (!gender) missingFields.push("gender");
  if (!photoUrl && !values.hasPhoto) missingFields.push("photo");

  const dataIssues = Array.isArray(live?.dataIssues)
    ? live.dataIssues
    : Array.isArray(json.dataIssues)
      ? json.dataIssues
      : [];
  const blockingIssues = dataIssues.filter((issue) => !STALE_NON_BLOCKING_ISSUES.includes(String(issue)));
  const isProfileComplete = missingFields.filter((field) => field !== "photo").length === 0 && blockingIssues.length === 0;

  values.missingFields = missingFields;
  values.isProfileComplete = isProfileComplete;
  values.dataStatus = isProfileComplete ? "COMPLETE" : "INCOMPLETE";
}

/* ------------------------------------------------------------------ */
/* Anomaly detection                                                   */
/* ------------------------------------------------------------------ */

function collectAnomalies(json, context) {
  const key = json.__syncKey;
  const seen = context.anomalyKeys;

  const report = (type, field, value, extra = "") => {
    const dedupe = `${type}|${key}|${field}|${value}`;
    if (seen.has(dedupe)) return;
    seen.add(dedupe);
    context.anomalies[type].push({ key, field, value: String(value), extra });
  };

  for (const field of ["dob", "dateOfBirth", "rawDob"]) {
    if (!hasValue(json[field])) continue;
    const parsed = parseDateValue(json[field]);
    if (!parsed) {
      report("corruptDob", field, json[field]);
      continue;
    }
    if (field !== "rawDob" && parsed.getUTCFullYear() >= CURRENT_YEAR) {
      report("futureDob", field, json[field]);
    }
  }

  for (const field of PIN_FIELDS) {
    if (!hasValue(json[field])) continue;
    const digits = String(json[field]).replace(/\D/g, "");
    if (digits.length !== 6) report("malformedPin", field, json[field]);
  }

  for (const field of ["address", "presentAddress", "permanentAddress", "sourceAddressRaw"]) {
    if (!hasValue(json[field])) continue;
    const match = String(json[field]).match(/PIN(?:NO\.?|CODE)?\s*[:\-]?\s*(\d{6,})/i);
    if (match && match[1].length > 6) report("truncatedPinInAddress", field, match[1]);
  }
}

/* ------------------------------------------------------------------ */
/* Database access                                                     */
/* ------------------------------------------------------------------ */

async function connect() {
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is not configured.");
  const dnsServers = (process.env.MONGODB_DNS_SERVERS || "")
    .split(",")
    .map((server) => server.trim())
    .filter(Boolean);
  if (dnsServers.length) {
    setServers(dnsServers);
    dns.setServers(dnsServers);
  }
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 20_000 });
}

function writeBackup(documents) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = path.join(BACKUP_DIR, `students-backup-${stamp}.json`);
  fs.writeFileSync(file, EJSON.stringify(documents, { relaxed: false }, 2), "utf8");
  return file;
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

async function main() {
  log("=== RCLD ISLAMPUR STUDENT SYNC ===");
  log(`Mode: ${DRY_RUN ? "DRY RUN (no writes)" : "LIVE WRITE"}`);
  log(`Source: ${SOURCE_FILE}`);

  if (!fs.existsSync(SOURCE_FILE)) throw new Error(`Source JSON not found: ${SOURCE_FILE}`);

  const rawRows = JSON.parse(fs.readFileSync(SOURCE_FILE, "utf8"));
  if (!Array.isArray(rawRows)) throw new Error("The source JSON must be an array of student documents.");
  const rows = reviveExtendedJson(rawRows);
  log(`JSON rows parsed: ${rows.length}`);

  // Group duplicate rows by registration key. No data is lost: the most
  // complete row wins and missing fields are filled from the duplicates.
  const groups = new Map();
  let missingIdentity = 0;
  for (const row of rows) {
    const key = primaryKeyOf(row);
    if (!key) {
      missingIdentity += 1;
      continue;
    }
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }

  const duplicateGroups = [...groups.entries()].filter(([, group]) => group.length > 1);
  const duplicateExtraRows = rows.length - groups.size - missingIdentity;
  const jsonStudents = [...groups.entries()].map(([key, group]) => mergeJsonRows(group, key));

  await connect();
  const db = mongoose.connection.db;
  const students = db.collection(STUDENTS_COLLECTION);
  const counters = db.collection(COUNTER_COLLECTION);

  const liveDocs = await students.find({}).toArray();
  const liveIds = new Set(liveDocs.map((doc) => String(doc._id)));
  const liveByCode = new Map();
  const duplicateLiveCodes = [];
  for (const doc of liveDocs) {
    for (const code of codeCandidates(doc)) {
      if (liveByCode.has(code) && String(liveByCode.get(code)._id) !== String(doc._id)) {
        duplicateLiveCodes.push({ code, ids: [String(liveByCode.get(code)._id), String(doc._id)] });
        continue;
      }
      if (!liveByCode.has(code)) liveByCode.set(code, doc);
    }
  }

  const usedLiveIds = new Set();
  const context = {
    idConflicts: [],
    anomalies: {
      corruptDob: [],
      futureDob: [],
      malformedPin: [],
      truncatedPinInAddress: []
    },
    anomalyKeys: new Set(),
    issuedKeys: new Set(),
    unissuedKeys: new Set()
  };

  const operations = [];
  const matchedKeys = new Set();
  const newKeys = new Set();
  const finalIds = new Map(); // idCardNo -> [keys]

  const liveById = new Map(liveDocs.map((doc) => [String(doc._id), doc]));

  for (const json of jsonStudents) {
    collectAnomalies(json, context);
    let live = null;
    for (const code of codeCandidates(json)) {
      const candidate = liveByCode.get(code);
      if (candidate && !usedLiveIds.has(String(candidate._id))) {
        live = candidate;
        break;
      }
    }
    // Final fallback: the export keeps the original _id even when its legacy
    // registration code was later repaired in the live collection.
    if (!live && json._id) {
      const candidate = liveById.get(String(json._id));
      if (candidate && !usedLiveIds.has(String(candidate._id))) live = candidate;
    }
    if (live) {
      usedLiveIds.add(String(live._id));
      matchedKeys.add(json.__syncKey);
    } else {
      newKeys.add(json.__syncKey);
    }

    const values = buildSyncValues(json, live, context);
    recalculateQuality(values, live, json);

    const finalId = normalizeId(firstText(values.idCardNumber, values.idCardNo, live?.idCardNumber, live?.idCardNo));
    if (finalId) {
      if (!finalIds.has(finalId)) finalIds.set(finalId, []);
      finalIds.get(finalId).push(json.__syncKey);
    }

    if (live) {
      operations.push({
        updateOne: {
          filter: { _id: live._id },
          update: { $set: values },
          upsert: false
        }
      });
    } else {
      const filterOr = [];
      for (const [field, value] of Object.entries({
        regnNo: values.regnNo,
        stCode: values.stCode,
        normalizedStCode: values.normalizedStCode,
        enrollmentNo: values.enrollmentNo,
        studentCode: values.studentCode
      })) {
        if (hasValue(value)) filterOr.push({ [field]: value });
      }
      const update = { $set: values };
      const jsonId = json._id;
      if (jsonId && !liveIds.has(String(jsonId))) update.$setOnInsert = { _id: jsonId };
      operations.push({
        updateOne: {
          filter: filterOr.length ? { $or: filterOr } : { regnNo: json.__syncKey },
          update,
          upsert: true
        }
      });
    }
  }

  const duplicateIdAssignments = [...finalIds.entries()].filter(([, keys]) => keys.length > 1);

  // Highest ID card suffix across JSON and live documents.
  let jsonHighest = 0;
  let liveHighest = 0;
  for (const row of rows) {
    const value = normalizeId(firstText(row.idCardNumber, row.idCardNo));
    if (/^RCLD\/ID-NO\//.test(value)) jsonHighest = Math.max(jsonHighest, serialOf(value));
  }
  for (const doc of liveDocs) {
    const value = normalizeId(firstText(doc.idCardNumber, doc.idCardNo));
    if (/^RCLD\/ID-NO\//.test(value)) liveHighest = Math.max(liveHighest, serialOf(value));
  }
  const highestFound = Math.max(jsonHighest, liveHighest);
  const counterDoc = await counters.findOne({ _id: COUNTER_ID });
  const existingCounter = Number(counterDoc?.lastIssuedNumber) || 0;
  const nextCounter = Math.max(existingCounter, highestFound);

  const issuedFromJson = jsonStudents.filter((row) => normalizeId(firstText(row.idCardNumber, row.idCardNo))).length;
  const anomaliesTotal = Object.values(context.anomalies).reduce((sum, list) => sum + list.length, 0);

  log("");
  log("--- SUMMARY ---");
  log(`Live students before sync: ${liveDocs.length}`);
  log(`JSON unique students after duplicate merge: ${jsonStudents.length}`);
  log(`Duplicate registration groups merged: ${duplicateGroups.length} (extra rows: ${duplicateExtraRows})`);
  log(`Rows without a usable identity code: ${missingIdentity}`);
  log(`Matched existing live students: ${matchedKeys.size}`);
  log(`New students to insert: ${newKeys.size}`);
  log(`Issued in JSON: ${issuedFromJson}`);
  log(`Unissued in JSON: ${rows.length - issuedFromJson}`);
  log(`Highest ID card number: ${highestFound ? `RCLD/ID-NO/${String(highestFound).padStart(4, "0")}` : "none"}`);
  log(`Existing counter: ${existingCounter}`);
  log(`Counter after sync: ${nextCounter}`);
  log(`Next newly issued number: RCLD/ID-NO/${String(nextCounter + 1).padStart(4, "0")}`);
  log(`Planned $set updates: ${operations.length} (${matchedKeys.size} existing, ${newKeys.size} inserts)`);

  log("");
  log("--- ID CARD CONFLICTS ---");
  if (context.idConflicts.length === 0) {
    log("None. Live ID card numbers are consistent with the JSON.");
  } else {
    log(`${context.idConflicts.length} live-vs-JSON conflict(s); live values will be kept:`);
    for (const conflict of context.idConflicts.slice(0, 50)) {
      log(`  ${conflict.key}: live=${conflict.live} json=${conflict.json}`);
    }
    if (context.idConflicts.length > 50) log(`  ... and ${context.idConflicts.length - 50} more`);
  }

  log("");
  log("--- DUPLICATES ---");
  if (duplicateGroups.length === 0) {
    log("No duplicate registration keys in the JSON.");
  } else {
    for (const [key, group] of duplicateGroups.slice(0, 25)) log(`  regnNo ${key}: ${group.length} JSON rows merged`);
    if (duplicateGroups.length > 25) log(`  ... and ${duplicateGroups.length - 25} more duplicate groups`);
  }
  if (duplicateIdAssignments.length === 0) {
    log("No duplicate ID card number assignments.");
  } else {
    for (const [id, keys] of duplicateIdAssignments) log(`  ${id} used by: ${keys.join(", ")}`);
  }
  if (duplicateLiveCodes.length) {
    log(`Live duplicate code aliases (first document wins for matching): ${duplicateLiveCodes.length}`);
  }

  log("");
  log("--- FLAGGED DATA ANOMALIES ---");
  if (anomaliesTotal === 0) {
    log("None.");
  } else {
    const labels = {
      corruptDob: "Corrupt / unparseable DOB",
      futureDob: "Future or implausible DOB",
      malformedPin: "Malformed PIN field",
      truncatedPinInAddress: "Truncated PIN in address text"
    };
    for (const [type, list] of Object.entries(context.anomalies)) {
      if (!list.length) continue;
      log(`${labels[type] || type}: ${list.length}`);
      for (const item of list.slice(0, 20)) log(`  ${item.key} ${item.field}=${item.value}`);
      if (list.length > 20) log(`  ... and ${list.length - 20} more`);
    }
  }

  if (DRY_RUN) {
    log("");
    log("Dry run complete. No database writes and no counter changes were made.");
    log(`Re-run with --live to apply these ${operations.length} targeted $set operations and set the counter to ${nextCounter}.`);
    return;
  }

  log("");
  log("--- BACKUP ---");
  const backupFile = writeBackup(liveDocs);
  log(`Live students collection backed up to: ${backupFile}`);

  log("");
  log("--- WRITING ---");
  let inserted = 0;
  let modified = 0;
  const writeErrors = [];
  for (let index = 0; index < operations.length; index += BATCH_SIZE) {
    const batch = operations.slice(index, index + BATCH_SIZE);
    const result = await students.bulkWrite(batch, { ordered: false });
    inserted += result.upsertedCount || 0;
    modified += result.modifiedCount || 0;
    for (const error of result.writeErrors || []) writeErrors.push(error);
    log(`  processed ${Math.min(index + batch.length, operations.length)} / ${operations.length}`);
  }

  await counters.updateOne(
    { _id: COUNTER_ID },
    { $max: { lastIssuedNumber: nextCounter } },
    { upsert: true }
  );

  log("");
  log("--- WRITE RESULT ---");
  log(`Inserted: ${inserted}`);
  log(`Modified: ${modified}`);
  log(`ID card counter lastIssuedNumber: ${nextCounter}`);
  log(`Next newly issued number: RCLD/ID-NO/${String(nextCounter + 1).padStart(4, "0")}`);
  if (writeErrors.length) {
    log(`Write errors: ${writeErrors.length}`);
    for (const error of writeErrors.slice(0, 20)) log(`  ${JSON.stringify(error)}`);
    process.exitCode = 1;
  } else {
    log("All targeted updates completed without write errors.");
  }
  log("No collections other than students and the ID card counter were modified.");
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.stack || error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  });
