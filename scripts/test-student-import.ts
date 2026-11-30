import assert from "node:assert/strict";
import {
  cleanLegacyName, courseFeeForLegacyLabel, extractIndianMobiles, financialYearForDate,
  normalizeLegacyCode, paymentDeduplicationKey, previewLegacyStudents
} from "../src/lib/import/student-import";

const rows = previewLegacyStudents([
  { St_Code: 21919, St_Name: "RAJDEEP DEY_21919", D_O_B: "01/01/2005", D_O_A: "01/04/2024", Sex: "Male", Ph_no: "9564896071,7001263275", Form_no: "F1", Address: "VILL. Islampur\nPO. Islampur\nPS. Islampur\nDIST. Uttar Dinajpur" },
  { St_Code: "21919", St_Name: "Student Two", D_O_B: "2030-01-01", D_O_A: "2024-04-01", Sex: "F", Ph_no: "12345", Form_no: "F1" }
]);
assert.equal(normalizeLegacyCode(21919.0), "21919");
assert.equal(rows[0].registrationCode, "21919");
assert.equal(rows[0].fullName, "RAJDEEP DEY");
assert.equal(cleanLegacyName("RAJDEEP DEY_21919", 21919), "RAJDEEP DEY");
assert.equal(rows[0].gender, "M");
assert.deepEqual(rows[0].phoneNumbers, ["9564896071", "7001263275"]);
assert.equal(rows[0].mobileNumber, "9564896071");
assert.equal(rows[0].guardianContactNumber, "7001263275");
assert.equal(rows[0].parsedAddress.postOffice, "Islampur");
assert.equal(rows[0].parsedAddress.policeStation, "Islampur");
assert.equal(rows[0].parsedAddress.district, "Uttar Dinajpur");
assert.ok(rows[0].issues.some(issue => issue.code === "DUPLICATE_REGISTRATION_CODE"));
assert.ok(rows[0].issues.some(issue => issue.code === "DUPLICATE_FORM_NUMBER"));
assert.ok(rows[1].issues.some(issue => issue.code === "DOB_AFTER_ADMISSION"));
assert.ok(rows[1].issues.some(issue => issue.code === "INVALID_PHONE"));
assert.equal(financialYearForDate("31/03/2025"), "2024-25");
assert.equal(financialYearForDate("01/04/2025"), "2025-26");
assert.equal(paymentDeduplicationKey({studentCode:"19144.0",receiptNo:1,paymentDate:"01/04/2025",amount:"500"}), "19144|2025-26|1|2025-04-01|50000");
assert.equal(courseFeeForLegacyLabel("SM-III").totalFeePaise, 360000);
assert.equal(courseFeeForLegacyLabel("SM-VI").totalFeePaise, 370000);
assert.equal(courseFeeForLegacyLabel("ROBOTICS").totalFeePaise, 1300000);
assert.equal(courseFeeForLegacyLabel("DOM_VIII").totalFeePaise, 900000);
assert.equal(courseFeeForLegacyLabel("SL FREE").totalFeePaise, 0);
assert.deepEqual(extractIndianMobiles("9564896071 / +91 7001263275").valid, ["9564896071", "7001263275"]);
console.log("Legacy student import normalization tests passed.");
