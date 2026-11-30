import Link from "next/link";
import { redirect } from "next/navigation";
import { requirePermission } from "@/lib/auth";
import { connectToDatabase } from "@/lib/db";
import { escapeRegex } from "@/lib/id-card-data";
import { idCardIssueSortPipeline } from "@/lib/student-sort";
import IdCardIssueClient, { type IssueItem } from "@/components/id-card/IdCardIssueClient";
import IdCardIssue from "@/models/IdCardIssue";

export const dynamic = "force-dynamic";
type SearchParams = { q?: string; category?: string; page?: string; limit?: string };
const PAGE_SIZES = [25, 50, 100, 500];

export default async function IdCardIssuePage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  try { await requirePermission("students.read"); } catch (error) { if (error instanceof Error && error.message === "UNAUTHENTICATED") redirect("/login"); return <div className="notice-panel"><b>Access restricted</b><p>You do not have permission to view the ID card issue register.</p></div>; }
  const params = await searchParams;
  const q = (params.q || "").trim().slice(0, 100);
  const category = params.category === "Diploma" || params.category === "Coding for Kids" ? params.category : "All";
  const requestedPage = Math.max(1, Math.min(10000, Number.parseInt(params.page || "1", 10) || 1));
  const requestedLimit = Number.parseInt(params.limit || "100", 10);
  const limit = PAGE_SIZES.includes(requestedLimit) ? requestedLimit : 100;
  const filter: Record<string, unknown> = { status: "Downloaded" };
  const clauses: Record<string, unknown>[] = [];
  if (category !== "All") filter.cardCategory = category;
  if (q) {
    const regex = new RegExp(escapeRegex(q), "i");
    clauses.push({ $or: [{ idCardNumber: regex }, { regnNo: regex }, { formNo: regex }, { applicantName: regex }, { mobile: regex }, { course: regex }] });
  }
  if (clauses.length) filter.$and = clauses;
  await connectToDatabase();
  const countFilter = category === "All" ? filter : { status: "Downloaded", ...(q ? filter.$and ? { $and: filter.$and } : {} : {}) };
  const [total, diplomaFilterCount, codingFilterCount] = await Promise.all([
    IdCardIssue.countDocuments(countFilter),
    IdCardIssue.countDocuments({ ...countFilter, cardCategory: "Diploma" }),
    IdCardIssue.countDocuments({ ...countFilter, cardCategory: "Coding for Kids" })
  ]);
  const pages = Math.max(1, Math.ceil(total / limit));
  const page = Math.min(requestedPage, pages);
  const docs = await IdCardIssue.aggregate(idCardIssueSortPipeline(filter, (page - 1) * limit, limit));
  const items: IssueItem[] = docs.map(item => ({
    id: String(item._id),
    idCardNumber: item.idCardNumber,
    studentId: String(item.studentId),
    formNo: item.formNo || "",
    regnNo: item.regnNo || "",
    applicantName: item.applicantName || "Name not recorded",
    photoUrl: item.photoUrl || "",
    course: item.course || "",
    cardCategory: item.cardCategory,
    templateName: item.templateName || "",
    batch: item.batch || "",
    mobile: item.mobile || "",
    issuedAt: item.issuedAt ? new Date(item.issuedAt).toISOString() : "",
    lastDownloadedAt: item.lastDownloadedAt ? new Date(item.lastDownloadedAt).toISOString() : "",
    status: "Downloaded" as const,
    idCardSerial: item.idCardSerial || 0
  }));

  const hrefFor = (nextPage: number) => {
    const query = new URLSearchParams();
    if (q) query.set("q", q);
    if (category !== "All") query.set("category", category);
    if (limit !== 100) query.set("limit", String(limit));
    if (nextPage > 1) query.set("page", String(nextPage));
    const suffix = query.toString();
    return "/dashboard/id-card-issue" + (suffix ? `?${suffix}` : "");
  };

  return <>
    <form className="student-filters" action="/dashboard/id-card-issue" method="get" role="search">
      <label className="student-filter-field"><span>Search</span><input type="search" name="q" defaultValue={q} placeholder="ID number, registration, name or mobile"/></label>
      <label className="student-filter-field"><span>Category</span><select name="category" defaultValue={category}><option value="All">All</option><option value="Diploma">Diploma</option><option value="Coding for Kids">Coding for Kids</option></select></label>
      <label className="student-filter-field"><span>Rows</span><select name="limit" defaultValue={String(limit)}>{PAGE_SIZES.map(size => <option key={size} value={size}>{size} per page</option>)}</select></label>
      <button className="primary-action" type="submit">Apply filters</button>
      {(q || category !== "All" || limit !== 100) && <a className="secondary-action" href="/dashboard/id-card-issue">Clear</a>}
    </form>
    <IdCardIssueClient items={items} counts={{ total, diploma: diplomaFilterCount, coding: codingFilterCount }} />
    <div className="student-pagination">
      <span className="student-page-info">Showing {total ? (page - 1) * limit + 1 : 0}–{Math.min(page * limit, total)} of {total.toLocaleString("en-IN")}</span>
      <div className="student-page-links">
        {page > 1 ? <Link className="student-page-link" href={hrefFor(page - 1)}>← Previous</Link> : <span className="student-page-link disabled">← Previous</span>}
        {page < pages ? <Link className="student-page-link" href={hrefFor(page + 1)}>Next →</Link> : <span className="student-page-link disabled">Next →</span>}
      </div>
    </div>
  </>;
}
