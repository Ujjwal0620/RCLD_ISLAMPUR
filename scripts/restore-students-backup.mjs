#!/usr/bin/env node
/**
 * One-time safe restore for the students collection.
 *
 * This script never drops/deletes the students collection. It only merges the
 * backup rows and upserts the deduplicated documents into the existing collection.
 */
import "dotenv/config";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promises as dns, setServers } from "node:dns";
import mongoose from "mongoose";

const COLLECTION_NAME = "students";
const BATCH_SIZE = 500;
const EXPECTED = { students: 4015, photoUrl: 257, idCardNo: 249, duplicateRows: 61 };
const CODE_FIELDS = ["regnNo", "stCode", "normalizedStCode", "studentNumber", "enrollmentNo", "studentCode"];
const PRIORITY_FIELDS = [
  "photoUrl", "idCardNo", "idCardNumber", "isIdDownloaded", "idIssuedAt", "lastDownloadedAt",
  "courseCode", "courseName", "address", "dob", "fatherOrHusbandName", "formNo", "mobileNumber"
];
const PROTECTED_FIELDS = [
  "photoUrl", "hasPhoto", "idCardNo", "idCardNumber", "isIdDownloaded", "isDownloaded", "idIssuedAt", "lastDownloadedAt"
];

function log(message = "") {
  console.log(message);
}

function resolveBackupPath() {
  const candidates = [
    process.argv[2],
    path.resolve(process.cwd(), "rcld_islampur.students.json"),
    path.join(os.homedir(), "Desktop", "rcld_islampur.students.json"),
    path.join(os.homedir(), "OneDrive", "Desktop", "rcld_islampur.students.json"),
    path.join(os.homedir(), "OneDrive", "Desktop", "rcld_islampur.students.json")
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return path.resolve(candidate);
  }
  throw new Error(`Backup file not found. Looked in:\n${candidates.join("\n")}`);
}

function reviveExtendedJson(value) {
  if (Array.isArray(value)) return value.map(reviveExtendedJson);
  if (!value || typeof value !== "object") return value;

  if (typeof value.$oid === "string") return new mongoose.Types.ObjectId(value.$oid);

  if (Object.prototype.hasOwnProperty.call(value, "$date")) {
    const raw = value.$date;
    if (raw instanceof Date) return raw;
    if (typeof raw === "string") return new Date(raw);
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

function normalizeCode(value) {
  return String(value ?? "").trim().replace(/\.0$/, "").toUpperCase();
}

function hasValue(value) {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim() !== "";
  if (typeof value === "number") return Number.isFinite(value) && value !== 0;
  if (typeof value === "boolean") return value;
  if (value instanceof Date) return !Number.isNaN(value.getTime());
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

function hasProtectedValue(value) {
  if (typeof value === "boolean") return value === true;
  if (value instanceof Date) return !Number.isNaN(value.getTime());
  return hasValue(value);
}

function firstCode(doc) {
  for (const field of CODE_FIELDS) {
    const code = normalizeCode(doc[field]);
    if (code) return code;
  }
  return "";
}

function completenessScore(doc) {
  let score = 0;
  for (const [key, value] of Object.entries(doc)) {
    if (key === "_id" || key === "__v") continue;
    if (!hasValue(value)) continue;
    score += PRIORITY_FIELDS.includes(key) ? 20 : 1;
  }
  return score;
}

function updatedTime(doc) {
  for (const field of ["updatedAt", "lastImportedAt", "createdAt"]) {
    const value = doc[field] instanceof Date ? doc[field] : new Date(doc[field] ?? 0);
    if (!Number.isNaN(value.getTime())) return value.getTime();
  }
  return 0;
}

function mergeDuplicateGroup(group) {
  const ordered = [...group].sort((a, b) => completenessScore(b) - completenessScore(a) || updatedTime(b) - updatedTime(a));
  const base = ordered[0];
  const fields = new Set();
  for (const doc of ordered) for (const key of Object.keys(doc)) fields.add(key);

  const merged = { ...base };
  for (const field of fields) {
    if (field === "_id" || hasValue(merged[field])) continue;
    for (const doc of ordered.slice(1)) {
      if (hasValue(doc[field])) {
        merged[field] = doc[field];
        break;
      }
    }
  }
  return merged;
}

function finalizeDocument(doc) {
  const next = { ...doc };
  const photoUrl = hasProtectedValue(next.photoUrl) ? String(next.photoUrl).trim() : "";
  next.photoUrl = photoUrl;
  next.hasPhoto = Boolean(photoUrl);

  const dob = hasValue(next.dob) ? next.dob : next.dateOfBirth;
  const fatherName = hasValue(next.fatherName) ? next.fatherName : next.fatherOrHusbandName;
  const address = hasValue(next.address) ? next.address : next.presentAddress;
  const primaryPhone = hasValue(next.primaryPhone)
    ? next.primaryPhone
    : hasValue(next.mobileNumber)
      ? next.mobileNumber
      : hasValue(next.studentMobile)
        ? next.studentMobile
        : (Array.isArray(next.phones) && next.phones[0]) || (Array.isArray(next.phoneNumbers) && next.phoneNumbers[0]);
  const qualification = hasValue(next.qualification) ? next.qualification : next.sourceQualification;
  const formNo = hasValue(next.formNo) ? next.formNo : next.formNumber;
  const gender = hasValue(next.gender) ? next.gender : next.sex;

  const missingFields = [];
  if (!hasValue(dob)) missingFields.push("dob");
  if (!hasValue(fatherName)) missingFields.push("fatherName");
  if (!hasValue(address)) missingFields.push("address");
  if (!hasValue(primaryPhone)) missingFields.push("primaryPhone");
  if (!hasValue(qualification)) missingFields.push("qualification");
  if (!hasValue(formNo)) missingFields.push("formNo");
  if (!hasValue(gender)) missingFields.push("gender");
  if (!photoUrl) missingFields.push("photo");

  const blockingIssues = Array.isArray(next.dataIssues)
    ? next.dataIssues.filter((issue) => !["NO_FEES_MAPPED", "INVALID_DOB", "INVALID_GENDER"].includes(issue))
    : [];
  next.missingFields = missingFields;
  next.isProfileComplete = missingFields.filter((field) => field !== "photo").length === 0 && blockingIssues.length === 0;
  next.dataStatus = next.isProfileComplete ? "COMPLETE" : "INCOMPLETE";
  return next;
}

function prepareDocument(merged, code) {
  const next = { ...merged };
  next.regnNo = code;
  next.normalizedStCode = code;
  next.stCode = code;
  next.currentStCode = code;
  next.studentNumber = code;
  next.studentCode = code;
  if (!hasValue(next.enrollmentNo)) next.enrollmentNo = code;
  const numericCode = Number(code.replace(/[^0-9]/g, ""));
  if (!hasValue(next.stCodeNumeric) && Number.isFinite(numericCode)) next.stCodeNumeric = numericCode;
  return finalizeDocument(next);
}

function preserveExistingProtectedValues(backupDoc, existingDoc) {
  if (!existingDoc) return { ...backupDoc };
  const next = { ...backupDoc };
  for (const field of PROTECTED_FIELDS) {
    if (!hasProtectedValue(next[field]) && hasProtectedValue(existingDoc[field])) next[field] = existingDoc[field];
  }
  return next;
}

async function connect() {
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI is not configured.");
  const dnsServers = (process.env.MONGODB_DNS_SERVERS ?? "")
    .split(",")
    .map((server) => server.trim())
    .filter(Boolean);
  if (dnsServers.length) {
    setServers(dnsServers);
    dns.setServers(dnsServers);
  }
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 20_000 });
}

async function main() {
  const backupPath = resolveBackupPath();
  log(`Reading backup: ${backupPath}`);
  const rawDocs = JSON.parse(fs.readFileSync(backupPath, "utf8"));
  if (!Array.isArray(rawDocs)) throw new Error("Backup file must contain a JSON array of student documents.");
  const docs = reviveExtendedJson(rawDocs);
  log(`Backup documents: ${docs.length}`);

  const groups = new Map();
  for (const doc of docs) {
    const code = firstCode(doc);
    if (!code) throw new Error(`Document ${String(doc._id)} has no usable regnNo/stCode.`);
    if (!groups.has(code)) groups.set(code, []);
    groups.get(code).push(doc);
  }

  const duplicateGroups = [...groups.entries()].filter(([, group]) => group.length > 1);
  const duplicateExtraRows = docs.length - groups.size;
  log(`Unique codes: ${groups.size}`);
  log(`Duplicate regnNo groups: ${duplicateGroups.length}`);
  log(`Duplicate extra rows to merge: ${duplicateExtraRows}`);

  const mergedDocuments = new Map();
  for (const [code, group] of groups) mergedDocuments.set(code, prepareDocument(mergeDuplicateGroup(group), code));

  await connect();
  const collection = mongoose.connection.db.collection(COLLECTION_NAME);
  log(`\nConnected. Existing ${COLLECTION_NAME} documents: ${await collection.countDocuments()}`);

  const existingDocs = await collection.find({}, {
    projection: {
      _id: 1, regnNo: 1, stCode: 1, normalizedStCode: 1, studentNumber: 1, enrollmentNo: 1, studentCode: 1,
      photoUrl: 1, hasPhoto: 1, idCardNo: 1, idCardNumber: 1, isIdDownloaded: 1, isDownloaded: 1, idIssuedAt: 1, lastDownloadedAt: 1
    }
  }).toArray();

  const existingByCode = new Map();
  const existingIds = new Set();
  for (const doc of existingDocs) {
    existingIds.add(String(doc._id));
    for (const field of CODE_FIELDS) {
      const code = normalizeCode(doc[field]);
      if (code && !existingByCode.has(code)) existingByCode.set(code, doc);
    }
  }

  const operations = [];
  let updatedTargets = 0;
  let insertedTargets = 0;
  let idConflicts = 0;
  for (const [code, merged] of mergedDocuments) {
    const existing = existingByCode.get(code);
    if (existing) {
      const docForWrite = finalizeDocument(preserveExistingProtectedValues(merged, existing));
      delete docForWrite._id;
      operations.push({ updateOne: { filter: { _id: existing._id }, update: { $set: docForWrite }, upsert: false } });
      updatedTargets++;
      continue;
    }

    const docForWrite = finalizeDocument(merged);
    const backupId = docForWrite._id;
    delete docForWrite._id;
    const update = { $set: docForWrite };
    if (backupId && !existingIds.has(String(backupId))) {
      update.$setOnInsert = { _id: backupId };
    } else {
      idConflicts++;
    }
    operations.push({
      updateOne: {
        filter: { $or: [{ normalizedStCode: code }, { regnNo: code }, { stCode: code }, { studentNumber: code }] },
        update,
        upsert: true
      }
    });
    insertedTargets++;
  }

  log(`Upsert plan: ${updatedTargets} existing updates, ${insertedTargets} insert candidates, ${idConflicts} _id conflicts avoided.`);

  let inserted = 0;
  let modified = 0;
  for (let index = 0; index < operations.length; index += BATCH_SIZE) {
    const batch = operations.slice(index, index + BATCH_SIZE);
    const result = await collection.bulkWrite(batch, { ordered: false });
    inserted += result.upsertedCount ?? 0;
    modified += result.modifiedCount ?? 0;
    log(`  written ${Math.min(index + batch.length, operations.length)} / ${operations.length}`);
  }
  log(`Bulk write complete: inserted ${inserted}, modified ${modified}.`);

  const afterDocs = await collection.find({}, {
    projection: { _id: 1, regnNo: 1, stCode: 1, normalizedStCode: 1, studentNumber: 1, enrollmentNo: 1, studentCode: 1, photoUrl: 1, idCardNo: 1, idCardNumber: 1 }
  }).toArray();
  const collectionCodes = new Set();
  for (const doc of afterDocs) {
    const code = firstCode(doc);
    if (code) collectionCodes.add(code);
  }
  const backupCodes = new Set(groups.keys());
  const untouchedExtraStudents = [...collectionCodes].filter((code) => !backupCodes.has(code));
  const photoUrlCount = afterDocs.filter((doc) => hasProtectedValue(doc.photoUrl)).length;
  const idCardNoCount = afterDocs.filter((doc) => hasProtectedValue(doc.idCardNo)).length;
  const idCardNumberCount = afterDocs.filter((doc) => hasProtectedValue(doc.idCardNumber)).length;

  const ok = (actual, expected) => actual === expected ? "OK" : `MISMATCH (expected ${expected})`;
  log("\nFinal verification:");
  log(`  Total unique students restored from backup: ${groups.size} ${ok(groups.size, EXPECTED.students)}`);
  log(`  Students collection total documents: ${afterDocs.length}`);
  log(`  Students collection total unique codes: ${collectionCodes.size}`);
  log(`  Pre-existing students not in backup (left untouched): ${untouchedExtraStudents.length}`);
  log(`  Students with photoUrl preserved: ${photoUrlCount} ${ok(photoUrlCount, EXPECTED.photoUrl)}`);
  log(`  Students with idCardNo preserved: ${idCardNoCount} ${ok(idCardNoCount, EXPECTED.idCardNo)}`);
  log(`  Students with idCardNumber preserved: ${idCardNumberCount}`);
  log(`  Duplicate shell rows merged cleanly: ${duplicateExtraRows} ${ok(duplicateExtraRows, EXPECTED.duplicateRows)}`);
  log(`  Duplicate regnNo groups merged: ${duplicateGroups.length}`);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  });
