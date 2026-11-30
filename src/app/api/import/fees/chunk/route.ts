import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth";
import { ensureCanonicalIndexes } from "@/lib/ensure-indexes";
import { buildFeeUpsertOperations, dedupeFeeRows, feeKey, normalizeFeeRow, type RawFeeRow } from "@/lib/import/canonical-rows";
import FeePayment from "@/models/FeePayment";
import ImportConflict from "@/models/ImportConflict";
import ImportSession from "@/models/ImportSession";
import Student from "@/models/Student";

export const runtime = "nodejs";
export const maxDuration = 300;

export async function POST(request: Request) {
  try {
    const actor = await requirePermission("students.create");
    await ensureCanonicalIndexes();
    const body = await request.json().catch(() => ({})) as { sessionId?: string; rows?: RawFeeRow[] };
    const sessionId = String(body.sessionId ?? "");
    const rows = Array.isArray(body.rows) ? body.rows.slice(0, 3000) : [];
    if (!sessionId || rows.length === 0) return NextResponse.json({ ok: false, error: "INVALID_CHUNK" }, { status: 400 });

    const session = await ImportSession.findOne({ sessionId, actorId: actor.id });
    if (!session) return NextResponse.json({ ok: false, error: "SESSION_NOT_FOUND" }, { status: 404 });
    if (session.status !== "RUNNING") return NextResponse.json({ ok: false, error: `SESSION_${session.status}` }, { status: 409 });

    const importedCodes = [...new Set((session.stCodes ?? []).map(String).filter(Boolean))];
    if (!importedCodes.length) return NextResponse.json({ ok: false, error: "STUDENT_PHASE_INCOMPLETE" }, { status: 409 });

    const deduped = dedupeFeeRows(rows);
    const normalizedRows = deduped.rows.map(normalizeFeeRow).filter((row): row is NonNullable<typeof row> => Boolean(row));
    const uniqueRows = new Map<string, (typeof normalizedRows)[number]>();
    for (const row of normalizedRows) {
      const key = feeKey(row);
      if (!uniqueRows.has(key)) uniqueRows.set(key, row);
    }
    const importedCodeSet = new Set(importedCodes);
    const unmatchedRows = [...uniqueRows.values()].filter((row) => !importedCodeSet.has(row.stCode));
    const matchedRows = [...uniqueRows.values()].filter((row) => importedCodeSet.has(row.stCode));

    const students = matchedRows.length
      ? await Student.find({ stCode: { $in: importedCodes } }).select("_id stCode course").lean()
      : [];
    const studentByCode = new Map<string, (typeof students)[number]>();
    for (const student of students) if (student.stCode) studentByCode.set(String(student.stCode), student);

    const operations = buildFeeUpsertOperations(matchedRows, {
      sessionId,
      syncBatchId: sessionId,
      fileName: session.fileName,
      studentByCode
    });
    if (operations.length) await FeePayment.bulkWrite(operations as never, { ordered: false });

    if (unmatchedRows.length) {
      const skippedOps = unmatchedRows.map((row) => ({
        updateOne: {
          filter: { sessionId, kind: "UNMATCHED_FEE", stCode: row.stCode, rowNumber: Number(row.set.sourceRow ?? 0) },
          update: {
            $set: {
              sessionId,
              fileName: session.fileName,
              kind: "UNMATCHED_FEE",
              stCode: row.stCode,
              rowNumber: Number(row.set.sourceRow ?? 0),
              primaryName: String(row.set.studentNameClean ?? ""),
              conflictingName: String(row.set.rawStudentName ?? ""),
              details: { amountPaid: row.amountPaid, mrNo: row.mrNo }
            },
            $setOnInsert: { status: "OPEN" }
          },
          upsert: true
        }
      }));
      await ImportConflict.bulkWrite(skippedOps as never, { ordered: false });
    }

    await ImportSession.updateOne({ sessionId }, {
      $inc: {
        "counts.matchedFees": matchedRows.length,
        "counts.unmatchedFeesSkipped": unmatchedRows.length,
        "counts.duplicatesMerged": deduped.conflicts.length,
        "counts.warnings": rows.length - normalizedRows.length
      }
    });

    return NextResponse.json({
      ok: true,
      received: rows.length,
      upserted: matchedRows.length,
      matchedFees: matchedRows.length,
      skippedUnmatchedFees: unmatchedRows.length,
      orphanFees: 0,
      duplicatesMerged: deduped.conflicts.length
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "FEE_CHUNK_FAILED";
    const status = message === "UNAUTHENTICATED" ? 401 : message === "FORBIDDEN" ? 403 : message.includes("E11000") ? 409 : 500;
    return NextResponse.json({ ok: false, error: message }, { status });
  }
}
