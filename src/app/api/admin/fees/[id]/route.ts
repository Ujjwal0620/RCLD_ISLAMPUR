import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth";
import { recalculateStudentFees } from "@/lib/import/fee-aggregate";
import { parseSafeDate } from "@/lib/import/canonical";
import FeePayment from "@/models/FeePayment";

export const runtime = "nodejs";

type Context = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, context: Context) {
  try {
    await requirePermission("students.update");
    const id = (await context.params).id;
    const body = await request.json().catch(() => ({})) as Record<string, unknown>;
    const set: Record<string, unknown> = {};
    if (body.amountPaid !== undefined) set.amountPaid = Number(body.amountPaid);
    if (body.mrNo !== undefined) set.mrNo = String(body.mrNo).trim().replace(/\.0+$/, "");
    if (body.course !== undefined) set.course = String(body.course).trim();
    if (body.paymentDate !== undefined) {
      const date = parseSafeDate(body.paymentDate);
      if (!date.date) return NextResponse.json({ ok: false, error: "INVALID_DATE" }, { status: 400 });
      set.paymentDate = date.date;
    }
    if (!Object.keys(set).length) return NextResponse.json({ ok: false, error: "NO_FIELDS" }, { status: 400 });
    const payment = await FeePayment.findByIdAndUpdate(id, { $set: set }, { new: true, runValidators: true }).lean();
    if (!payment) return NextResponse.json({ ok: false, error: "PAYMENT_NOT_FOUND" }, { status: 404 });
    await recalculateStudentFees(payment.studentId);
    return NextResponse.json({ ok: true, payment });
  } catch (error) {
    const message = error instanceof Error ? error.message : "UPDATE_FEE_FAILED";
    const status = message === "UNAUTHENTICATED" ? 401 : message === "FORBIDDEN" ? 403 : message.includes("E11000") ? 409 : 400;
    return NextResponse.json({ ok: false, error: message }, { status });
  }
}

export async function DELETE(_request: Request, context: Context) {
  try {
    await requirePermission("students.update");
    const payment = await FeePayment.findByIdAndDelete((await context.params).id).lean();
    if (!payment) return NextResponse.json({ ok: false, error: "PAYMENT_NOT_FOUND" }, { status: 404 });
    await recalculateStudentFees(payment.studentId);
    return NextResponse.json({ ok: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : "DELETE_FEE_FAILED";
    const status = message === "UNAUTHENTICATED" ? 401 : message === "FORBIDDEN" ? 403 : 400;
    return NextResponse.json({ ok: false, error: message }, { status });
  }
}
