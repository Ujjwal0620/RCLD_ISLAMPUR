import mongoose, { Schema, type Model, type InferSchemaType } from "mongoose";

const schema = new Schema({
  stCode: { type: String, required: true, trim: true, index: true },
  normalizedStCode: { type: String, trim: true, default: "", index: true },
  studentId: { type: Schema.Types.ObjectId, ref: "Student", default: null, index: true },
  studentNameClean: { type: String, default: "" },
  rawStudentName: { type: String, default: "" },
  course: { type: String, default: null },
  amountPaid: { type: Number, required: true, min: 0 },
  mrNo: { type: String, required: true, trim: true, default: "" },
  paymentDate: { type: Date, required: true, index: true },
  isMappedToStudent: { type: Boolean, default: false, index: true },
  source: { type: String, default: "EXCEL_IMPORT" },
  syncBatchId: { type: String, default: "", index: true },
  sourceFile: { type: String, default: "" },
  sourceRow: { type: Number, default: 0 },
  sessionId: { type: String, default: "" },
  breakup: {
    admissionFee: { type: Number, default: 0 },
    installment: { type: Number, default: 0 },
    labCharge: { type: Number, default: 0 },
    lateFine: { type: Number, default: 0 },
    other: { type: Number, default: 0 }
  },
  installmentMonth: { type: String, default: "" },
  paymentMode: { type: String, default: "" },
  referenceNumber: { type: String, default: "" },
  note: { type: String, default: "" },
  createdBy: { type: Schema.Types.ObjectId, ref: "User" }
}, { timestamps: true, collection: "student_fee_payments" });

schema.index({ stCode: 1, mrNo: 1, paymentDate: 1, amountPaid: 1 }, { unique: true });
schema.index({ studentId: 1, paymentDate: -1 });
schema.index({ stCode: 1, paymentDate: -1 }, { name: "fee_stcode_payment_date" });
schema.index({ studentId: 1 }, { name: "fee_student_id" });

export type FeePaymentDocument = InferSchemaType<typeof schema>;
const FeePayment = (mongoose.models.FeePayment as Model<FeePaymentDocument>) || mongoose.model("FeePayment", schema);
export default FeePayment;
