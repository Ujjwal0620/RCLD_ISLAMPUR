import assert from "node:assert/strict";
import { cleanStudentName, normalizeGender, normalizeStCode, parsePhones, parseSafeDate } from "../src/lib/import/canonical";
import { buildFeeUpsertOperations, dedupeFeeRows, dedupeStudentRows, feeKey, normalizeFeeRow, normalizeStudentRow } from "../src/lib/import/canonical-rows";
import { extractStCodeFromFilename } from "../src/lib/import/photo-name";

assert.equal(normalizeStCode("21919.0"), "21919");
assert.equal(normalizeStCode(" 6 "), "6");
assert.equal(cleanStudentName("RAJDEEP DEY_21919", "21919"), "RAJDEEP DEY");
assert.equal(normalizeGender(",M"), "M");
assert.equal(normalizeGender("F."), "F");
assert.equal(normalizeGender(" F'"), "F");
assert.equal(normalizeGender("3"), null);

assert.equal(parseSafeDate("01/01/0215").date, null);
assert.equal(parseSafeDate("01/01/1200").date, null);
assert.equal(parseSafeDate("01/01/0215").invalid, true);
assert.ok(parseSafeDate("17/11/2026").date);

const phones = parsePhones("9876543210, 9123456789,");
assert.deepEqual(phones.phones, ["9876543210", "9123456789"]);
assert.equal(phones.primaryPhone, "9876543210");

const students = dedupeStudentRows([
  { __row: 2, St_Code: "19150", St_Name: "SAHENA BANU_19150", D_O_A: "01/04/2025", Course: "SM-I", Ph_no: "9876543210" },
  { __row: 3, St_Code: "19150.0", St_Name: "SATYABRATA SIKDAR_19150", D_O_A: "01/04/2025", Course: "SM-I", St_Father: "FATHER", Qualification: "HSC" }
]);
assert.equal(students.rows.length, 1);
assert.equal(students.conflicts.length, 1);
assert.equal(students.conflicts[0].stCode, "19150");
const normalizedDuplicateWinner = normalizeStudentRow(students.rows[0]);
assert.equal(normalizedDuplicateWinner?.set.cleanName, "SATYABRATA SIKDAR");
assert.equal(normalizedDuplicateWinner?.set.studentNumber, "19150");
assert.equal(normalizedDuplicateWinner?.set.studentCode, "19150");
assert.equal(normalizedDuplicateWinner?.set.normalizedStCode, "19150");
assert.notEqual(normalizedDuplicateWinner?.set.studentNumber, "");

const secondStudent = normalizeStudentRow({ __row: 4, St_Code: "20256", St_Name: "JIBAN ROY_20256", D_O_A: "01/04/2025" });
assert.ok(secondStudent);
assert.notEqual(secondStudent.set.studentNumber, normalizedDuplicateWinner?.set.studentNumber);
assert.equal(secondStudent.set.studentNumber, "20256");

const feeRow = { __row: 2, St_Code: "21919", St_Name_cr: "RAJDEEP DEY", St_Name: "RAJDEEP DEY_21919", Course: "SM-III", Amt_Paid: "5000", MR_No: "1.0", D_O_P: "01/04/2025" };
const firstFee = normalizeFeeRow(feeRow);
const secondFee = normalizeFeeRow({ ...feeRow, __row: 3 });
assert.ok(firstFee && secondFee);
assert.equal(firstFee.mrNo, "1");
assert.equal(feeKey(firstFee), feeKey(secondFee));
assert.equal(dedupeFeeRows([feeRow, { ...feeRow, __row: 3 }]).rows.length, 1);

assert.ok(firstFee);
const orphanFee = normalizeFeeRow({ ...feeRow, __row: 4, St_Code: "99999" });
assert.ok(orphanFee);
const feeOperations = buildFeeUpsertOperations([firstFee, orphanFee], {
  sessionId: "session-1",
  syncBatchId: "session-1",
  fileName: "fees.xlsx",
  studentByCode: new Map([["21919", { _id: "student-1", course: "SM-III" }]])
});
assert.equal(feeOperations.length, 2);
for (const operation of feeOperations) {
  const update = operation.updateOne.update as Record<string, unknown>;
  assert.equal("$setOnInsert" in update, false);
  const set = update.$set as Record<string, unknown>;
  assert.equal(set.source, "EXCEL_IMPORT");
  assert.equal(set.sessionId, "session-1");
  assert.equal(set.syncBatchId, "session-1");
  assert.equal(set.sourceFile, "fees.xlsx");
}
assert.equal((feeOperations[0].updateOne.update as { $set: Record<string, unknown> }).$set.studentId, "student-1");
assert.equal((feeOperations[1].updateOne.update as { $set: Record<string, unknown> }).$set.studentId, null);

assert.equal(extractStCodeFromFilename("21919.jpg"), "21919");
assert.equal(extractStCodeFromFilename("RAJDEEP DEY_21919.png"), "21919");
assert.equal(extractStCodeFromFilename("ST_21919.jpeg"), "21919");
assert.equal(extractStCodeFromFilename("photo_00021919.jpg"), "00021919");

console.log("Canonical import edge cases passed: zero duplicate keys and data-quality normalization verified.");
