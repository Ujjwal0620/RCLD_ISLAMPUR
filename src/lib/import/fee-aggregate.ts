import FeePayment from "@/models/FeePayment";
import Student from "@/models/Student";

export async function recalculateStudentFees(studentId: unknown): Promise<void> {
  if (!studentId) return;
  const rows = await FeePayment.find({ studentId }).select("amountPaid paymentDate").lean();
  const total = rows.reduce((sum, row) => sum + Number(row.amountPaid ?? 0), 0);
  const last = rows.reduce<Date | null>((latest, row) => (!latest || (row.paymentDate && row.paymentDate > latest) ? row.paymentDate ?? latest : latest), null);
  await Student.updateOne(
    { _id: studentId },
    { $set: { totalFeesPaid: total, totalPaid: total, feePaymentsCount: rows.length, lastPaymentDate: last, hasFeesMapped: rows.length > 0, feeStatus: rows.length > 0 ? "PAID" : "N/A" } }
  );
}
