import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth";
import { ensureCanonicalIndexes } from "@/lib/ensure-indexes";
import { dedupeStudentRows, normalizeStudentRow, type RawStudentRow } from "@/lib/import/canonical-rows";
import ImportConflict from "@/models/ImportConflict";
import ImportSession from "@/models/ImportSession";
import Student from "@/models/Student";

export const runtime = "nodejs";
export const maxDuration = 300;

type ConflictPayload = { stCode?: string; rowNumber?: number; primaryName?: string; conflictingName?: string };

export async function POST(request: Request) {
  try {
    const actor = await requirePermission("students.create");
    await ensureCanonicalIndexes();
    const body = await request.json().catch(() => ({})) as { sessionId?: string; rows?: RawStudentRow[]; conflicts?: ConflictPayload[] };
    const sessionId = String(body.sessionId ?? "");
    const rows = Array.isArray(body.rows) ? body.rows.slice(0, 2000) : [];
    if (!sessionId || rows.length === 0) return NextResponse.json({ ok: false, error: "INVALID_CHUNK" }, { status: 400 });

    const session = await ImportSession.findOne({ sessionId, actorId: actor.id });
    if (!session) return NextResponse.json({ ok: false, error: "SESSION_NOT_FOUND" }, { status: 404 });
    if (session.status !== "RUNNING") return NextResponse.json({ ok: false, error: `SESSION_${session.status}` }, { status: 409 });

    const deduped = dedupeStudentRows(rows);
    const seenInSession = new Set(session.stCodes ?? []);
    const conflicts: ConflictPayload[] = [...(body.conflicts ?? []), ...deduped.conflicts];
    const normalizedRows: NonNullable<ReturnType<typeof normalizeStudentRow>>[] = [];
    const acceptedCodes: string[] = [];

    for (const row of deduped.rows) {
      const normalized = normalizeStudentRow(row);
      if (!normalized) {
        conflicts.push({ stCode: "", rowNumber: Number(row.__row ?? 0), primaryName: String(row.St_Name ?? ""), conflictingName: "MISSING_ST_CODE" });
        continue;
      }
      if (seenInSession.has(normalized.stCode)) {
        conflicts.push({ stCode: normalized.stCode, rowNumber: Number(row.__row ?? 0), primaryName: normalized.set.cleanName as string, conflictingName: "CROSS_CHUNK_DUPLICATE" });
        continue;
      }
      seenInSession.add(normalized.stCode);
      acceptedCodes.push(normalized.stCode);
      normalizedRows.push(normalized);
    }

    const existingCodes = new Set<string>();
    if (acceptedCodes.length) {
      const matchedStudents = await Student.find({ stCode: { $in: acceptedCodes } }).select("stCode").lean();
      for (const doc of matchedStudents) if (doc.stCode) existingCodes.add(String(doc.stCode));
    }
    const operations = normalizedRows.map((normalized) => ({
      updateOne: {
        filter: { stCode: normalized.stCode },
        update: { $set: normalized.set, $setOnInsert: { photoUrl: "", hasPhoto: false, photoVersion: 0 } },
        upsert: true
      }
    }));

    let inserted = 0;
    let updated = 0;
    if (operations.length) {
      const result = await Student.bulkWrite(operations as never, { ordered: false });
      inserted = (result.upsertedCount ?? 0) || 0;
      updated = (result.modifiedCount ?? 0) || 0;
      if (inserted === 0 && updated === 0) {
        inserted = acceptedCodes.filter((code) => !existingCodes.has(code)).length;
        updated = acceptedCodes.length - inserted;
      }
    }

    if (acceptedCodes.length) await ImportSession.updateOne({ sessionId }, { $addToSet: { stCodes: { $each: acceptedCodes } } });

    const conflictOps = conflicts
      .filter((conflict) => String(conflict.stCode ?? "") !== "")
      .map((conflict) => ({
        updateOne: {
          filter: { sessionId, kind: "DUPLICATE_ST_CODE", stCode: String(conflict.stCode), rowNumber: Number(conflict.rowNumber ?? 0) },
          update: {
            $set: {
              sessionId,
              fileName: session.fileName,
              kind: "DUPLICATE_ST_CODE",
              stCode: String(conflict.stCode),
              rowNumber: Number(conflict.rowNumber ?? 0),
              primaryName: String(conflict.primaryName ?? ""),
              conflictingName: String(conflict.conflictingName ?? ""),
              details: { source: "student_chunk" }
            },
            $setOnInsert: { status: "OPEN" }
          },
          upsert: true
        }
      }));
    if (conflictOps.length) await ImportConflict.bulkWrite(conflictOps as never, { ordered: false });

    await ImportSession.updateOne({ sessionId }, {
      $inc: {
        "counts.inserted": inserted,
        "counts.updated": updated,
        "counts.duplicatesMerged": deduped.conflicts.length,
        "counts.conflicts": conflicts.length,
        "counts.warnings": deduped.rows.reduce((sum, row) => sum + (normalizeStudentRow(row)?.warnings.length ?? 0), 0)
      }
    });

    return NextResponse.json({ ok: true, received: rows.length, inserted, updated, duplicatesMerged: deduped.conflicts.length, conflicts: conflicts.length });
  } catch (error) {
    const message = error instanceof Error ? error.message : "STUDENT_CHUNK_FAILED";
    const status = message === "UNAUTHENTICATED" ? 401 : message === "FORBIDDEN" ? 403 : message.includes("E11000") ? 409 : 500;
    return NextResponse.json({ ok: false, error: message }, { status });
  }
}
