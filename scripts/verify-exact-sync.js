/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-unused-vars */
require("dotenv").config();
const dns = require("node:dns").promises;
const mongoose = require("mongoose");
const XLSX = require("xlsx");

const FILE = "C:\\Users\\karma\\Downloads\\Admission List 01.04.2025 TO 17.11.2026.xlsx";

const norm = (value) => String(value ?? "").trim().replace(/^\uFEFF/, "").replace(/\.0+$/, "").replace(/\s+/g, "").replace(/[^0-9A-Za-z/-]/g, "");
const cleanName = (value, code) => String(value ?? "").trim().replace(new RegExp(`_${code}$`), "").replace(/_\d+$/, "").replace(/\s+/g, " ").trim();
const asDate = (value) => {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate() + (value.getUTCHours() >= 12 ? 1 : 0), 12));
  const text = String(value ?? "").trim();
  const match = text.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})$/);
  if (!match) return new Date(0);
  const year = Number(match[3]) <= 30 ? 2000 + Number(match[3]) : Number(match[3]) < 100 ? 1900 + Number(match[3]) : Number(match[3]);
  return new Date(Date.UTC(year, Number(match[2]) - 1, Number(match[1]), 12));
};
const dateText = (value) => {
  const date = value instanceof Date ? new Date(value.getTime() + 5.5 * 60 * 60 * 1000) : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return `${String(date.getUTCDate()).padStart(2, "0")}-${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][date.getUTCMonth()]}-${date.getUTCFullYear()}`;
};
const amount = (value) => Math.round((Number(value) || 0) * 100) / 100;
const phone = (value) => String(value ?? "").match(/\d{10}/)?.[0] ?? "";

function parseWorkbook() {
  const workbook = XLSX.readFile(FILE, { cellDates: true });
  const studentRows = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]], { header: 1, defval: "", raw: true }).slice(1);
  const byCode = new Map();
  for (const row of studentRows) {
    const stCode = norm(row[0]);
    if (!stCode || byCode.has(stCode)) continue;
    byCode.set(stCode, {
      stCode,
      cleanName: cleanName(row[1], stCode),
      dob: asDate(row[2]),
      gender: String(row[3] ?? "").trim().toUpperCase() === "M" ? "M" : String(row[3] ?? "").trim().toUpperCase() === "F" ? "F" : "",
      fatherName: String(row[4] ?? "").trim(),
      address: String(row[5] ?? "").trim(),
      primaryPhone: phone(row[6]),
      qualification: String(row[7] ?? "").trim(),
      formNo: String(row[8] ?? "").trim().replace(/\.0+$/, ""),
      admissionDate: asDate(row[9]),
      course: String(row[10] ?? "").trim().toUpperCase()
    });
  }
  let feeRows = [];
  for (const name of workbook.SheetNames.slice(1)) {
    const rows = XLSX.utils.sheet_to_json(workbook.Sheets[name], { header: 1, defval: "", raw: true });
    const header = (rows[0] ?? []).map(String);
    if (!(header.includes("St_Code") && header.includes("Amt_Paid") && header.includes("MR_No") && header.includes("D_O_P"))) continue;
    feeRows = rows.slice(1).map((row) => ({
      stCode: norm(row[header.indexOf("St_Code")]),
      mrNo: String(row[header.indexOf("MR_No")] ?? "").trim().replace(/\.0+$/, ""),
      paymentDate: asDate(row[header.indexOf("D_O_P")]),
      amountPaid: amount(row[header.indexOf("Amt_Paid")]),
      course: String(row[header.indexOf("Course")] ?? "").trim().toUpperCase()
    }));
  }
  return { students: [...byCode.values()], fees: feeRows };
}

async function connect() {
  if (process.env.MONGODB_DNS_SERVERS) dns.setServers(process.env.MONGODB_DNS_SERVERS.split(",").map((server) => server.trim()).filter(Boolean));
  await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 15000 });
  return mongoose.connection.db;
}

async function syncOnce(db, source, batchId) {
  const studentsCol = db.collection("students");
  const feesCol = db.collection("student_fee_payments");
  const codes = source.students.map((student) => student.stCode);
  const codeSet = new Set(codes);
  const assetFields = ["photoUrl", "photoPublicId", "hasPhoto", "photoVersion", "idCardNo", "idCardNumber", "idCardSerial", "isIdDownloaded", "isDownloaded", "idIssuedAt", "lastDownloadedAt"];
  const beforeAssets = new Map();
  const existing = await studentsCol.find({ stCode: { $in: codes } }).project({ stCode: 1, ...Object.fromEntries(assetFields.map((field) => [field, 1])) }).toArray();
  for (const student of existing) {
    const record = Object.fromEntries(assetFields.map((field) => [field, student[field]]));
    if (!beforeAssets.has(String(student.stCode)) || Object.values(record).some((value) => value !== "" && value != null && value !== false)) beforeAssets.set(String(student.stCode), record);
  }

  const studentOps = source.students.map((student) => ({
    updateOne: {
      filter: { stCode: student.stCode },
      update: {
        $set: {
          ...student,
          normalizedStCode: student.stCode,
          currentStCode: student.stCode,
          studentNumber: student.stCode,
          studentCode: student.stCode,
          stCodeNumeric: Number(student.stCode.replace(/[^0-9]/g, "")) || 0,
          fullName: student.cleanName,
          studentName: student.cleanName,
          applicantName: student.cleanName,
          dateOfBirth: student.dob,
          dateOfAdmission: student.admissionDate,
          currentAdmissionDate: student.admissionDate,
          courseName: student.course,
          currentCourse: student.course,
          source: "EXCEL_IMPORT",
          lastImportedAt: new Date()
        },
        $setOnInsert: { photoUrl: "", hasPhoto: false, photoVersion: 0 }
      },
      upsert: true
    }
  }));
  await studentsCol.bulkWrite(studentOps, { ordered: false });

  const staleStudents = await studentsCol.find({ $nor: [
    { stCode: { $in: codes } },
    { normalizedStCode: { $in: codes } },
    { studentNumber: { $in: codes } }
  ] }).project({ _id: 1 }).toArray();
  const staleIds = staleStudents.map((student) => student._id);
  if (staleIds.length) {
    await Promise.all([
      db.collection("student_enrollments").deleteMany({ studentId: { $in: staleIds } }),
      db.collection("enrollments").deleteMany({ studentId: { $in: staleIds } }),
      db.collection("idCardIssues").deleteMany({ studentId: { $in: staleIds } }),
      db.collection("feeledgerentries").deleteMany({ studentId: { $in: staleIds } }),
      db.collection("studentfeepayments").deleteMany({ studentId: { $in: staleIds } })
    ]);
    await studentsCol.deleteMany({ _id: { $in: staleIds } });
  }

  const feeByKey = new Map();
  for (const row of source.fees) {
    if (!codeSet.has(row.stCode)) continue;
    const key = `${row.stCode}|${row.mrNo}|${row.paymentDate.toISOString()}|${Math.round(row.amountPaid * 100)}`;
    if (!feeByKey.has(key)) feeByKey.set(key, row);
  }
  const studentDocs = await studentsCol.find({ stCode: { $in: codes } }).project({ _id: 1, stCode: 1, course: 1 }).toArray();
  const studentByCode = new Map(studentDocs.map((student) => [String(student.stCode), student]));
  await feesCol.deleteMany({});
  const feeOps = [...feeByKey.values()].map((row) => {
    const student = studentByCode.get(row.stCode);
    return {
      updateOne: {
        filter: { stCode: row.stCode, mrNo: row.mrNo, paymentDate: row.paymentDate, amountPaid: row.amountPaid },
        update: { $set: {
          stCode: row.stCode,
          normalizedStCode: row.stCode,
          mrNo: row.mrNo,
          paymentDate: row.paymentDate,
          amountPaid: row.amountPaid,
          studentId: student?._id ?? null,
          isMappedToStudent: Boolean(student),
          studentNameClean: student?.cleanName ?? "",
          course: row.course || student?.course || "",
          source: "EXCEL_IMPORT",
          syncBatchId: batchId,
          sourceFile: "Admission List 01.04.2025 TO 17.11.2026.xlsx"
        } },
        upsert: true
      }
    };
  });
  if (feeOps.length) await feesCol.bulkWrite(feeOps, { ordered: false });

  const groups = await feesCol.aggregate([
    { $match: { studentId: { $ne: null } } },
    { $group: { _id: "$studentId", total: { $sum: "$amountPaid" }, count: { $sum: 1 }, last: { $max: "$paymentDate" } } }
  ]).toArray();
  const groupMap = new Map(groups.map((group) => [String(group._id), group]));
  const allStudents = await studentsCol.find({}).project({ _id: 1, totalFee: 1, fee: 1 }).toArray();
  const summaryOps = allStudents.map((student) => {
    const group = groupMap.get(String(student._id));
    const count = Number(group?.count ?? 0);
    const total = Number(group?.total ?? 0);
    const configured = Number(student.totalFee ?? student.fee ?? 0);
    return {
      updateOne: {
        filter: { _id: student._id },
        update: { $set: {
          totalFeesPaid: total,
          totalPaid: total,
          feePaymentsCount: count,
          lastPaymentDate: group?.last ?? null,
          hasFeesMapped: count > 0,
          feeStatus: count === 0 ? "N/A" : configured > 0 && total < configured ? "PARTIAL" : "PAID"
        } }
      }
    };
  });
  if (summaryOps.length) await studentsCol.bulkWrite(summaryOps, { ordered: false });

  const afterStudents = await studentsCol.find({ stCode: { $in: codes } }).project({ stCode: 1, ...Object.fromEntries(assetFields.map((field) => [field, 1])) }).toArray();
  const afterByCode = new Map(afterStudents.map((student) => [String(student.stCode), student]));
  const assetFailures = [];
  for (const [code, before] of beforeAssets) {
    const after = afterByCode.get(code);
    if (!after) continue;
    for (const field of assetFields) {
      const beforeValue = before[field];
      if (beforeValue !== "" && beforeValue != null && beforeValue !== false && String(after[field] ?? "") !== String(beforeValue)) assetFailures.push(`${code}.${field}`);
    }
  }
  return assetFailures;
}

async function verify() {
  const db = await connect();
  const source = parseWorkbook();
  const codeSet = new Set(source.students.map((student) => student.stCode));
  const matchedFees = source.fees.filter((fee) => codeSet.has(fee.stCode));
  const expected = {
    students: 3222,
    fees: 11424,
    feeStudents: 3085,
    amount: 11644660
  };
  const assetFailuresFirst = await syncOnce(db, source, "verify-pass-1");
  const first = await collect(db);
  const assetFailuresSecond = await syncOnce(db, source, "verify-pass-2");
  const second = await collect(db);
  const checks = {
    totalStudents: second.students === expected.students,
    totalMatchedFees: second.fees === expected.fees,
    feeStudents: second.feeStudents === expected.feeStudents,
    totalAmount: second.amount === expected.amount,
    spotStudent: second.spotStudent && second.spotStudent.cleanName === "ZUNNOORAIN" && dateText(second.spotStudent.dob) === "24-Jun-2013" && second.spotStudent.gender === "M" && second.spotStudent.fatherName === "MD JAMIL AKHTER" && second.spotStudent.primaryPhone === "6296440331" && second.spotStudent.qualification === "VI" && second.spotStudent.formNo === "903775" && dateText(second.spotStudent.admissionDate) === "14-Apr-2025" && second.spotStudent.course === "SM-III",
    spotFees: second.spotFees.length === 6 && second.spotFeeTotal === 3500 && second.spotFees.map((fee) => `${fee.mrNo}|${dateText(fee.paymentDate)}|${fee.amountPaid}`).join(",") === "581|13-Apr-2025|500,1553|20-May-2025|500,1795|01-Jun-2025|500,3045|09-Jul-2025|500,3706|03-Aug-2025|500,5227|08-Oct-2025|1000",
    assetsPreserved: assetFailuresFirst.length === 0 && assetFailuresSecond.length === 0,
    idempotent: first.students === second.students && first.fees === second.fees && first.amount === second.amount && first.spotFeeTotal === second.spotFeeTotal
  };
  console.log(JSON.stringify({ expected, first, second, checks, allPassed: Object.values(checks).every(Boolean), assetFailures: [...assetFailuresFirst, ...assetFailuresSecond] }, null, 2));
  await mongoose.disconnect();
  if (!Object.values(checks).every(Boolean)) process.exit(1);
}

async function collect(db) {
  const studentsCol = db.collection("students");
  const feesCol = db.collection("student_fee_payments");
  const students = await studentsCol.countDocuments({});
  const fees = await feesCol.countDocuments({});
  const feeStudents = (await feesCol.distinct("studentId")).filter(Boolean).length;
  const amountRows = await feesCol.aggregate([{ $group: { _id: null, total: { $sum: "$amountPaid" } } }]).toArray();
  const spotStudent = await studentsCol.findOne({ stCode: "18999" });
  const spotFees = await feesCol.find({ $or: [{ stCode: "18999" }, { normalizedStCode: "18999" }, { studentId: spotStudent?._id }] }).sort({ paymentDate: 1 }).toArray();
  return {
    students,
    fees,
    feeStudents,
    amount: amountRows[0]?.total ?? 0,
    spotStudent: spotStudent ? { cleanName: spotStudent.cleanName, dob: spotStudent.dob, gender: spotStudent.gender, fatherName: spotStudent.fatherName, primaryPhone: spotStudent.primaryPhone, qualification: spotStudent.qualification, formNo: spotStudent.formNo, admissionDate: spotStudent.admissionDate, course: spotStudent.course } : null,
    spotFees: spotFees.map((fee) => ({ mrNo: String(fee.mrNo), paymentDate: fee.paymentDate, amountPaid: fee.amountPaid })),
    spotFeeTotal: spotFees.reduce((sum, fee) => sum + (Number(fee.amountPaid) || 0), 0)
  };
}

verify().catch((error) => { console.error(error); process.exit(1); });
