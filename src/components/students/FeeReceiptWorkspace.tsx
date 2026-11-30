"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Printer, Save, Search } from "lucide-react";
import FeeReceiptSheet, { type FeeReceiptData } from "@/components/students/FeeReceiptSheet";
import { formatINR } from "@/lib/format";

type SearchResult = { stCode: string; name: string; course: string; phone: string };
type Breakup = FeeReceiptData["breakup"];

type Props = { initialStCode?: string; initialName?: string; initialCourse?: string; initialTotalFee?: number; initialDueAmount?: number; profileMode?: boolean };

const today = () => {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const value = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
  return `${value("year")}-${value("month")}-${value("day")}`;
};
const emptyBreakup: Breakup = { admissionFee: 0, installment: 0, labCharge: 0, lateFine: 0, other: 0 };

export function printFeeReceipt() {
  if (typeof document === "undefined") return;
  document.body.classList.add("printing-fee-receipt");
  window.print();
  window.setTimeout(() => document.body.classList.remove("printing-fee-receipt"), 250);
}

export default function FeeReceiptWorkspace({ initialStCode = "", initialName = "", initialCourse = "", initialTotalFee = 0, initialDueAmount = 0, profileMode = false }: Props) {
  const router = useRouter();
  const [query, setQuery] = useState(initialStCode);
  const [results, setResults] = useState<SearchResult[]>([]);
  const [selected, setSelected] = useState<SearchResult | null>(initialStCode ? { stCode: initialStCode, name: initialName, course: initialCourse, phone: "" } : null);
  const [receiptNo, setReceiptNo] = useState("");
  const [paymentDate, setPaymentDate] = useState(today());
  const [studentName, setStudentName] = useState(initialName);
  const [course, setCourse] = useState(initialCourse);
  const [installmentMonth, setInstallmentMonth] = useState("");
  const [paymentMode, setPaymentMode] = useState("Cash");
  const [referenceNumber, setReferenceNumber] = useState("");
  const [note, setNote] = useState("");
  const [breakup, setBreakup] = useState<Breakup>(emptyBreakup);
  const [totals, setTotals] = useState({ totalFee: initialTotalFee, dueAmount: initialDueAmount });
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);

  const total = Object.values(breakup).reduce((sum, value) => sum + Number(value || 0), 0);

  async function search() {
    setMessage("");
    try {
      const response = await fetch(`/api/search/students?q=${encodeURIComponent(query)}`, { cache: "no-store" });
      const data = await response.json().catch(() => ({})) as { results?: SearchResult[]; error?: string };
      if (!response.ok) throw new Error(data.error || "SEARCH_FAILED");
      setResults(data.results ?? []);
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "SEARCH_FAILED");
    }
  }

  function choose(result: SearchResult) {
    setSelected(result);
    setStudentName(result.name);
    setCourse(result.course);
    setQuery(result.stCode);
    setResults([]);
  }

  async function save() {
    if (!selected) { setMessage("SELECT_STUDENT"); return; }
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch("/api/admin/fees/receipt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          stCode: selected.stCode,
          mrNo: receiptNo,
          paymentDate,
          studentName,
          course,
          installmentMonth,
          paymentMode,
          referenceNumber,
          note,
          breakup
        })
      });
      const data = await response.json().catch(() => ({})) as { ok?: boolean; error?: string; totals?: { totalFee: number; dueAmount: number } };
      if (!response.ok || !data.ok) throw new Error(data.error || "RECEIPT_SAVE_FAILED");
      setTotals(data.totals ?? totals);
      setMessage("Receipt saved and ready to print.");
      router.refresh();
    } catch (caught) {
      setMessage(caught instanceof Error ? caught.message : "RECEIPT_SAVE_FAILED");
    } finally {
      setBusy(false);
    }
  }

  const receipt: FeeReceiptData = {
    studentName,
    stCode: selected?.stCode || "",
    course,
    receiptNo,
    paymentDate,
    breakup,
    installmentMonth,
    paymentMode,
    referenceNumber,
    note,
    totalFees: totals.totalFee,
    dueAmount: Math.max(0, totals.dueAmount - total)
  };

  return <div className="fee-entry-workspace">
    <div className="fee-entry-controls">
      <div className="erp-card">
        <div className="erp-card-head"><div><h2>{profileMode ? "Fee Receipt" : "Fee Entry"}</h2><p>{profileMode ? "Student details are loaded from this profile. Enter receipt details and print." : "Search by name, Registration No. (St_Code), phone or form number."}</p></div></div>
        {!profileMode && <div className="fee-search-row"><input value={query} placeholder="Type a name, St_Code, phone or form number" onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === "Enter") void search(); }} /><button type="button" className="secondary-action" onClick={() => void search()}><Search size={15} /> Find student</button></div>}
        {!profileMode && results.length > 0 && <div className="fee-search-results">{results.map(result => <button type="button" key={result.stCode || result.name} onClick={() => choose(result)}><b>{result.name}</b><span>{result.stCode || "—"} · {result.course || "—"} · {result.phone || "—"}</span></button>)}</div>}
        {selected && <p className="toast-message">Selected: <b>{selected.name}</b> · {selected.stCode}</p>}
        <div className="student-form-grid">
          <label>Receipt No.<input value={receiptNo} onChange={event => setReceiptNo(event.target.value)} /></label>
          <label>Payment date<input type="date" value={paymentDate} onChange={event => setPaymentDate(event.target.value)} /></label>
          <label>Student name<input value={studentName} onChange={event => setStudentName(event.target.value)} /></label>
          <label>Course<input value={course} onChange={event => setCourse(event.target.value)} /></label>
          <label>Installment month<input value={installmentMonth} placeholder="e.g. April 2025" onChange={event => setInstallmentMonth(event.target.value)} /></label>
          <label>Payment mode<select value={paymentMode} onChange={event => setPaymentMode(event.target.value)}><option>Cash</option><option>UPI</option><option>Bank Transfer</option><option>Card</option><option>Cheque</option><option>Demand Draft</option></select></label>
          {(["admissionFee", "installment", "labCharge", "lateFine", "other"] as const).map(key => <label key={key}>{key === "admissionFee" ? "Admission Fee" : key === "labCharge" ? "Lab Charge" : key === "lateFine" ? "Late Fine" : key === "other" ? "Others" : "Installment"}<input type="number" min={0} value={breakup[key] || ""} onChange={event => setBreakup({ ...breakup, [key]: Number(event.target.value) })} /></label>)}
          <label>Reference<input value={referenceNumber} onChange={event => setReferenceNumber(event.target.value)} /></label>
          <label className="form-full">Note / details<textarea value={note} onChange={event => setNote(event.target.value)} /></label>
        </div>
        <div className="fee-entry-total"><span>Auto-calculated total</span><b>{formatINR(total)}</b></div>
        {message && <p className={message.includes("saved") ? "toast-message" : "form-error"}>{message}</p>}
        <div className="form-actions"><button type="button" className="primary-action" disabled={busy} onClick={() => void save()}><Save size={15} /> Save receipt</button><button type="button" className="secondary-action" onClick={printFeeReceipt}><Printer size={15} /> Print / Save as PDF</button></div>
      </div>
    </div>
    <div className="fee-entry-preview"><span className="eyebrow">LIVE HALF-A4 PREVIEW</span><FeeReceiptSheet data={receipt} /></div>
  </div>;
}
