"use client";

function escapeHtml(value) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]
  );
}

function formatDateDDMMYYYY(value) {
  if (!value) return "";
  const str = String(value).trim();
  if (/^\d{2}[/-]\d{2}[/-]\d{4}$/.test(str)) return str.replace(/-/g, "/");
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) {
    const [yyyy, mm, dd] = str.slice(0, 10).split("-");
    return `${dd}/${mm}/${yyyy}`;
  }
  const parsed = new Date(str);
  if (Number.isNaN(parsed.getTime())) return str;
  return `${String(parsed.getDate()).padStart(2, "0")}/${String(parsed.getMonth() + 1).padStart(2, "0")}/${parsed.getFullYear()}`;
}

function formatGender(value) {
  const v = String(value || "").trim().toUpperCase();
  if (v === "M") return "Male";
  if (v === "F") return "Female";
  if (v === "O") return "Other";
  return String(value || "").trim();
}

function extractTownFromRaw(raw) {
  if (!raw || typeof raw !== "string") return "";
  const first = raw
    .split(/\b(?:P\.?\s*O|P\.?\s*S|DIST|DISTRICT|PIN|STATE)\b/i)[0]
    .replace(/^VILL(?:AGE)?[\s:-]*/i, "")
    .replace(/[,+-\s]+$/, "")
    .trim();
  return first || raw.trim();
}

export function buildRcldRegistrationFormHtml(student, origin = "") {
  if (!student) return "";

  const enrollments = Array.isArray(student.enrollments) ? student.enrollments : [];
  const activeEnrollment =
    student.activeEnrollment ||
    enrollments.find((e) => e.status === "ACTIVE") ||
    enrollments[enrollments.length - 1] ||
    null;

  const aecCode = student.aecCode || "RCLD/ISL-001";
  const courseName = activeEnrollment?.courseName || student.courseName || student.course || "";
  const courseCode = activeEnrollment?.courseCode || student.courseCode || "";
  const courseAndCode =
    courseName && courseCode && courseName.toUpperCase() !== courseCode.toUpperCase()
      ? `${courseName} (${courseCode})`
      : courseName || courseCode;

  const regNoAec =
    student.regnNo ||
    student.masterProfile?.currentStCode ||
    activeEnrollment?.stCode ||
    student.enrollmentNo ||
    "";
  const admissionDate = formatDateDDMMYYYY(
    student.admissionDate || student.dateOfAdmission || activeEnrollment?.admissionDate || student.createdAt
  );
  const reference =
    student.reference || student.referralName || student.marketingEmployeeName || "";
  const formNo = student.formNo || "";
  const regNoHo = student.registrationNoHo || "";

  const fullName = student.applicantName || student.name || student.masterProfile?.fullName || "";
  const fatherName =
    student.fatherName || student.fatherOrHusbandName || student.masterProfile?.fatherName || "";
  const motherName = student.motherName || "";
  const dob = formatDateDDMMYYYY(student.dateOfBirth || student.dob || student.masterProfile?.dob);
  const nationality = student.nationality || "Indian";
  const gender = formatGender(student.sex || student.gender || student.masterProfile?.gender);
  const aadharNo = student.aadhaarNumber || "";

  const rawFallback = student.presentAddress || student.address || student.sourceAddressRaw || "";
  const present = {
    town: student.village || student.ward || student.presentAddress || extractTownFromRaw(rawFallback),
    po: student.postOffice || student.po || "",
    ps: student.policeStation || student.ps || "",
    district: student.district || "",
    state: student.state || "",
    pin: student.pin || student.pincode || "",
    landmark: student.nearestLandmark || "",
  };

  const hasCustomPermanent =
    !student.sameAsPresentAddress &&
    Boolean(
      student.permanentAddress ||
        student.permanentPostOffice ||
        student.permanentPoliceStation ||
        student.permanentDistrict ||
        student.permanentState ||
        student.permanentPin ||
        student.permanentNearestLandmark
    );

  const permanent = hasCustomPermanent
    ? {
        town: student.permanentAddress || "",
        po: student.permanentPostOffice || "",
        ps: student.permanentPoliceStation || "",
        district: student.permanentDistrict || "",
        state: student.permanentState || "",
        pin: student.permanentPin || "",
        landmark: student.permanentNearestLandmark || "",
      }
    : { ...present };

  // Split comma-separated phone numbers gracefully if guardianContactNumber is empty
  let studentMobile = String(student.mobileNumber || student.phone || "").trim();
  let guardianMobile = String(student.guardianContactNumber || student.altPhone || "").trim();
  if (!guardianMobile && /[,/]/.test(studentMobile)) {
    const parts = studentMobile.split(/[,/]/).map((s) => s.trim()).filter(Boolean);
    studentMobile = parts[0] || "";
    guardianMobile = parts[1] || "";
  }
  const whatsappNo = student.whatsappNumber || "";
  const email = student.email || "";

  const rawQualifications = Array.isArray(student.qualifications)
    ? student.qualifications.filter(
        (q) => q && (q.examCourse || q.collegeInstitute || q.boardUniversity || q.year || q.percentage)
      )
    : [];

  const qualRows = rawQualifications.length
    ? rawQualifications.slice(0, 3)
    : student.qualification || student.sourceQualification
      ? [
          {
            examCourse: student.qualification || student.sourceQualification || "",
            collegeInstitute: "",
            boardUniversity: "",
            year: "",
            percentage: "",
          },
        ]
      : [];

  while (qualRows.length < 2) {
    qualRows.push({
      examCourse: "",
      collegeInstitute: "",
      boardUniversity: "",
      year: "",
      percentage: "",
    });
  }

  const qualRowsHtml = qualRows
    .map(
      (q) => `<tr>
        <td>${escapeHtml(q.examCourse || "")}</td>
        <td>${escapeHtml(q.collegeInstitute || "")}</td>
        <td>${escapeHtml(q.boardUniversity || "")}</td>
        <td>${escapeHtml(q.year || "")}</td>
        <td>${escapeHtml(q.percentage ? (String(q.percentage).includes("%") ? q.percentage : `${q.percentage}%`) : "")}</td>
      </tr>`
    )
    .join("");

  const photoUrl = student.photoUrl || student.masterProfile?.photoUrl || "";
  const logoUrl = `${origin}/assets/logo.png`;

  const encPhoto = Boolean(student.enclosures?.stampPhoto || photoUrl);
  const encAadhar = Boolean(
    student.enclosures?.aadharBirthCert ||
      student.enclosures?.qualifyingCertificates ||
      aadharNo
  );
  const encMarksheet = Boolean(
    student.enclosures?.marksheetCertificate ||
      student.enclosures?.matricAdmitCard ||
      rawQualifications.length > 0
  );

  const footerDate = formatDateDDMMYYYY(
    student.declarationDate || student.admissionDate || student.dateOfAdmission || new Date()
  );
  const footerPlace = student.declarationPlace || "Islampur";

  const photoHtml = photoUrl
    ? `<img src="${escapeHtml(photoUrl)}" alt="Student Photograph" />`
    : `<svg viewBox="0 0 120 140" width="100%" height="100%" aria-label="Passport Photo Placeholder">
         <rect width="120" height="140" fill="#d9dde2"/>
         <circle cx="60" cy="48" r="24" fill="#6b7280"/>
         <path d="M16 140 C16 102, 34 86, 60 86 C86 86, 104 102, 104 140 Z" fill="#6b7280"/>
       </svg>`;

  const renderAddressCard = (title, addr) => `
    <div class="rcld-address-card">
      <div class="rcld-address-subheader">${escapeHtml(title)}</div>
      <div class="rcld-address-body">
        <div class="rcld-field"><span class="rcld-label">Town/Ward/Village</span><span class="rcld-underline">${escapeHtml(addr.town)}</span></div>
        <div class="rcld-field"><span class="rcld-label">Post Office</span><span class="rcld-underline">${escapeHtml(addr.po)}</span></div>
        <div class="rcld-field"><span class="rcld-label">Police Station</span><span class="rcld-underline">${escapeHtml(addr.ps)}</span></div>
        <div class="rcld-field"><span class="rcld-label">District</span><span class="rcld-underline">${escapeHtml(addr.district)}</span></div>
        <div class="rcld-row">
          <div class="rcld-field" style="flex:0 0 58%"><span class="rcld-label">State</span><span class="rcld-underline">${escapeHtml(addr.state)}</span></div>
          <div class="rcld-field" style="flex:1"><span class="rcld-label">Pin</span><span class="rcld-underline">${escapeHtml(addr.pin)}</span></div>
        </div>
        <div class="rcld-field"><span class="rcld-label">Nearest Landmark</span><span class="rcld-underline">${escapeHtml(addr.landmark)}</span></div>
      </div>
    </div>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <base href="${escapeHtml(origin)}/" />
  <title>RCLD Student Registration Form - ${escapeHtml(fullName || "Student")}</title>
  <style>
    @page { size: A4 portrait; margin: 0; }
    * { box-sizing: border-box; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
    html, body { margin: 0; padding: 0; background: #ffffff; font-family: Arial, Helvetica, sans-serif; color: #111111; }
    .rcld-a4-sheet {
      width: 210mm;
      height: 296mm;
      max-height: 296mm;
      padding: 5.5mm 6.5mm 6mm 6.5mm;
      margin: 0 auto;
      background: #ffffff;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      overflow: hidden;
    }

    /* HEADER */
    .rcld-header {
      display: flex;
      align-items: center;
      gap: 4mm;
      padding-bottom: 2.5mm;
      border-bottom: 1.5px solid #0652a5;
    }
    .rcld-logo-wrap {
      width: 28mm;
      height: 26mm;
      flex-shrink: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: visible;
    }
    .rcld-logo-wrap img {
      width: auto;
      height: 100%;
      max-width: 100%;
      max-height: 100%;
      object-fit: contain;
      display: block;
    }
    .rcld-header-center {
      flex: 1;
      text-align: center;
      display: flex;
      flex-direction: column;
      align-items: center;
    }
    .rcld-org-title {
      margin: 0;
      font-size: 16.5pt;
      font-weight: 800;
      color: #0652a5;
      letter-spacing: 0.25px;
      line-height: 1.15;
      text-transform: uppercase;
    }
    .rcld-form-subtitle {
      margin: 1mm 0 1.8mm 0;
      font-size: 13pt;
      font-weight: 700;
      color: #0652a5;
      line-height: 1.1;
    }
    .rcld-pill-row {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .rcld-pill-line {
      flex: 1;
      height: 1.5px;
      background: #0652a5;
    }
    .rcld-center-pill {
      background: #0652a5;
      color: #ffffff;
      font-size: 13.5pt;
      font-weight: 700;
      padding: 1.3mm 15mm;
      border-radius: 999px;
      line-height: 1.15;
      white-space: nowrap;
    }

    /* SECTION BARS */
    .rcld-section { margin-top: 2mm; }
    .rcld-section-bar {
      background: #0652a5;
      color: #ffffff;
      font-size: 10.5pt;
      font-weight: 700;
      padding: 1.5mm 3.5mm;
      border-radius: 4px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      line-height: 1.2;
    }
    .rcld-section-bar-connected { border-radius: 4px 4px 0 0; }
    .rcld-section-box {
      border: 1.3px solid #084f9f;
      border-top: none;
      border-radius: 0 0 5px 5px;
      padding: 2.2mm 3mm 2.6mm 3mm;
    }

    /* ROWS & UNDERLINES */
    .rcld-row { display: flex; align-items: flex-end; gap: 3mm; margin-bottom: 2.4mm; }
    .rcld-row:last-child { margin-bottom: 0; }
    .rcld-field { display: flex; align-items: flex-end; gap: 2mm; min-width: 0; }
    .rcld-label {
      font-size: 8.8pt;
      font-weight: 700;
      color: #111111;
      white-space: nowrap;
      line-height: 1.2;
      padding-bottom: 0.4mm;
    }
    .rcld-underline {
      flex: 1;
      min-width: 10mm;
      border-bottom: 1px solid #084f9f;
      min-height: 4.8mm;
      padding: 0 1.5mm 0.5mm 1.5mm;
      font-size: 9pt;
      font-weight: 600;
      color: #0f172a;
      line-height: 1.2;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .rcld-placeholder { color: #9ca3af; font-weight: 500; letter-spacing: 1.2px; font-size: 8.5pt; }

    /* SECTION 1: OFFICE */
    .rcld-office-grid { display: flex; align-items: stretch; }
    .rcld-office-left { width: 72%; padding-right: 3mm; display: flex; flex-direction: column; justify-content: space-between; }
    .rcld-office-right { width: 28%; border-left: 1.3px solid #084f9f; padding-left: 3mm; display: flex; flex-direction: column; justify-content: space-between; }
    .rcld-ho-stack { display: flex; flex-direction: column; gap: 0.8mm; }

    /* SECTION 2: APPLICANT */
    .rcld-applicant-grid { display: flex; align-items: flex-start; gap: 4mm; }
    .rcld-applicant-fields { flex: 1; display: flex; flex-direction: column; gap: 2.8mm; }
    .rcld-applicant-fields .rcld-label { min-width: 26mm; }
    .rcld-applicant-fields .rcld-label-auto { min-width: auto; }
    .rcld-photo-frame {
      width: 35mm;
      height: 41mm;
      flex-shrink: 0;
      border: 2.5px solid #cbd5e1;
      padding: 1.2mm;
      background: #ffffff;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .rcld-photo-inner {
      width: 100%;
      height: 100%;
      background: #d9dde2;
      overflow: hidden;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .rcld-photo-inner img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      object-position: center top;
      display: block;
    }

    /* SECTION 3: ADDRESS */
    .rcld-address-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 3mm; margin-top: 1.8mm; }
    .rcld-address-card {
      border-left: 1.3px solid #084f9f;
      border-right: 1.3px solid #084f9f;
      border-top: 1.3px solid #084f9f;
      border-radius: 5px 5px 0 0;
      overflow: hidden;
    }
    .rcld-address-subheader {
      background: #c8e5fb;
      color: #0453a8;
      font-size: 9.5pt;
      font-weight: 700;
      padding: 1.3mm 3mm;
      border-bottom: 1px solid #084f9f;
    }
    .rcld-address-body { padding: 2mm 2.5mm 2.4mm 2.5mm; display: flex; flex-direction: column; gap: 2.4mm; }

    /* SECTION 4: CONTACT */
    .rcld-contact-grid { display: grid; grid-template-columns: 1fr 1fr; padding: 2.2mm 2mm 1.2mm 2mm; }
    .rcld-contact-col { display: flex; flex-direction: column; gap: 2.6mm; }
    .rcld-contact-left { padding-right: 3.5mm; border-right: 1.3px solid #084f9f; }
    .rcld-contact-right { padding-left: 3.5mm; }

    /* SECTION 5: QUALIFICATION */
    .rcld-qual-table { width: 100%; border-collapse: collapse; margin-top: 1.8mm; table-layout: fixed; }
    .rcld-qual-table th, .rcld-qual-table td {
      border: 1px solid #000000;
      padding: 1.6mm 1.5mm;
      font-size: 8.6pt;
      text-align: center;
      vertical-align: middle;
      word-wrap: break-word;
    }
    .rcld-qual-table th { background: #ffffff; color: #111111; font-weight: 700; height: 9mm; }
    .rcld-qual-table td { background: #ffffff; color: #111111; font-weight: 500; height: 8.5mm; }

    /* SECTION 6: ENCLOSURES */
    .rcld-enclosures-row { display: flex; align-items: center; gap: 9mm; padding: 2.8mm 2mm 1.2mm 2mm; }
    .rcld-checkbox-item { display: flex; align-items: center; gap: 2mm; font-size: 8.8pt; font-weight: 700; color: #111111; }
    .rcld-checkbox-box {
      width: 4.2mm;
      height: 4.2mm;
      border: 1.4px solid #0652a5;
      border-radius: 1.5px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 9pt;
      font-weight: 800;
      color: #0652a5;
      line-height: 1;
      background: #ffffff;
    }

    /* FOOTER */
    .rcld-footer-sign {
      display: grid;
      grid-template-columns: 1fr 1fr 1.85fr;
      gap: 6mm;
      margin-top: 3.5mm;
      padding: 0 1mm;
      align-items: end;
    }
    .rcld-sign-block { display: flex; flex-direction: column; align-items: center; }
    .rcld-sign-value {
      width: 100%;
      min-height: 8.5mm;
      display: flex;
      align-items: flex-end;
      justify-content: center;
      padding-bottom: 1mm;
      font-size: 9pt;
      font-weight: 600;
      border-bottom: 1px solid #333333;
    }
    .rcld-sign-line { min-height: 10mm; }
    .rcld-sign-label { margin-top: 1.3mm; font-size: 9pt; font-weight: 700; color: #111111; }
  </style>
</head>
<body>
  <main class="rcld-a4-sheet">
    <!-- HEADER -->
    <header class="rcld-header">
      <div class="rcld-logo-wrap"><img src="${escapeHtml(logoUrl)}" alt="RCLD Logo" /></div>
      <div class="rcld-header-center">
        <h1 class="rcld-org-title">RASHTRIYA COMPUTER LITERACY DRIVE</h1>
        <div class="rcld-form-subtitle">Student Registration Form</div>
        <div class="rcld-pill-row">
          <span class="rcld-pill-line"></span>
          <span class="rcld-center-pill">RCLD Islampur</span>
          <span class="rcld-pill-line"></span>
        </div>
      </div>
    </header>

    <!-- 1. OFFICE / REGISTRATION DETAILS -->
    <section class="rcld-section">
      <div class="rcld-section-bar rcld-section-bar-connected">
        <span>Office / Registration Details</span>
        <span>To be filled by HO</span>
      </div>
      <div class="rcld-section-box">
        <div class="rcld-office-grid">
          <div class="rcld-office-left">
            <div class="rcld-row">
              <div class="rcld-field" style="flex:0 0 42%"><span class="rcld-label">AEC Code</span><span class="rcld-underline">${escapeHtml(aecCode)}</span></div>
              <div class="rcld-field" style="flex:1"><span class="rcld-label">Course and course code</span><span class="rcld-underline">${escapeHtml(courseAndCode)}</span></div>
            </div>
            <div class="rcld-row">
              <div class="rcld-field" style="flex:0 0 60%"><span class="rcld-label">Registration No (AEC)</span><span class="rcld-underline">${escapeHtml(regNoAec)}</span></div>
              <div class="rcld-field" style="flex:1"><span class="rcld-label">Date</span><span class="rcld-underline">${escapeHtml(admissionDate)}</span></div>
            </div>
            <div class="rcld-row">
              <div class="rcld-field" style="flex:1"><span class="rcld-label">Reference</span><span class="rcld-underline">${escapeHtml(reference)}</span></div>
            </div>
          </div>
          <div class="rcld-office-right">
            <div class="rcld-row">
              <div class="rcld-field" style="flex:1"><span class="rcld-label">Form No.</span><span class="rcld-underline">${escapeHtml(formNo)}</span></div>
            </div>
            <div class="rcld-ho-stack">
              <span class="rcld-label">Registration No.(HO)</span>
              <span class="rcld-underline">${escapeHtml(regNoHo)}</span>
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- 2. APPLICANT DETAILS -->
    <section class="rcld-section">
      <div class="rcld-section-bar rcld-section-bar-connected"><span>Applicant Details</span></div>
      <div class="rcld-section-box">
        <div class="rcld-applicant-grid">
          <div class="rcld-applicant-fields">
            <div class="rcld-row"><div class="rcld-field" style="flex:1"><span class="rcld-label">Full Name</span><span class="rcld-underline">${escapeHtml(fullName)}</span></div></div>
            <div class="rcld-row"><div class="rcld-field" style="flex:1"><span class="rcld-label">Father's Name</span><span class="rcld-underline">${escapeHtml(fatherName)}</span></div></div>
            <div class="rcld-row"><div class="rcld-field" style="flex:1"><span class="rcld-label">Mother's Name</span><span class="rcld-underline">${escapeHtml(motherName)}</span></div></div>
            <div class="rcld-row">
              <div class="rcld-field" style="flex:0 0 54%"><span class="rcld-label">Date of Birth</span><span class="rcld-underline">${dob ? escapeHtml(dob) : '<span class="rcld-placeholder">DD / MM / YYYY</span>'}</span></div>
              <div class="rcld-field" style="flex:1"><span class="rcld-label rcld-label-auto">Nationality</span><span class="rcld-underline">${escapeHtml(nationality)}</span></div>
            </div>
            <div class="rcld-row">
              <div class="rcld-field" style="flex:0 0 40%"><span class="rcld-label">Gender</span><span class="rcld-underline">${escapeHtml(gender)}</span></div>
              <div class="rcld-field" style="flex:1"><span class="rcld-label rcld-label-auto">Aadhar No.</span><span class="rcld-underline">${escapeHtml(aadharNo)}</span></div>
            </div>
          </div>
          <div class="rcld-photo-frame"><div class="rcld-photo-inner">${photoHtml}</div></div>
        </div>
      </div>
    </section>

    <!-- 3. ADDRESS DETAILS -->
    <section class="rcld-section">
      <div class="rcld-section-bar"><span>Address Details</span></div>
      <div class="rcld-address-grid">
        ${renderAddressCard("Present Address", present)}
        ${renderAddressCard("Permanent Address", permanent)}
      </div>
    </section>

    <!-- 4. CONTACT DETAILS -->
    <section class="rcld-section">
      <div class="rcld-section-bar"><span>Contact Details</span></div>
      <div class="rcld-contact-grid">
        <div class="rcld-contact-col rcld-contact-left">
          <div class="rcld-field"><span class="rcld-label">Student Mobile No.</span><span class="rcld-underline">${escapeHtml(studentMobile)}</span></div>
          <div class="rcld-field"><span class="rcld-label">Guardian Mobile No.</span><span class="rcld-underline">${escapeHtml(guardianMobile)}</span></div>
        </div>
        <div class="rcld-contact-col rcld-contact-right">
          <div class="rcld-field"><span class="rcld-label">Whatsapp Number</span><span class="rcld-underline">${escapeHtml(whatsappNo)}</span></div>
          <div class="rcld-field"><span class="rcld-label">Email Address</span><span class="rcld-underline">${escapeHtml(email)}</span></div>
        </div>
      </div>
    </section>

    <!-- 5. QUALIFICATION DETAILS -->
    <section class="rcld-section">
      <div class="rcld-section-bar"><span>Qualification Details</span></div>
      <table class="rcld-qual-table">
        <thead>
          <tr>
            <th style="width:21%">Class/Semester/Course</th>
            <th style="width:35%">Institute/School/College</th>
            <th style="width:24%">Board/Council/University</th>
            <th style="width:8%">Year</th>
            <th style="width:12%">Percentage</th>
          </tr>
        </thead>
        <tbody>${qualRowsHtml}</tbody>
      </table>
    </section>

    <!-- 6. ENCLOSURES & FOOTER -->
    <section class="rcld-section">
      <div class="rcld-section-bar"><span>Enclosures</span></div>
      <div class="rcld-enclosures-row">
        <div class="rcld-checkbox-item"><span class="rcld-checkbox-box">${encPhoto ? "✓" : ""}</span><span>Passport Size Photograph</span></div>
        <div class="rcld-checkbox-item"><span class="rcld-checkbox-box">${encAadhar ? "✓" : ""}</span><span>Aadhar/Birth Certificate</span></div>
        <div class="rcld-checkbox-item"><span class="rcld-checkbox-box">${encMarksheet ? "✓" : ""}</span><span>Marksheet / Certificate</span></div>
      </div>
      <footer class="rcld-footer-sign">
        <div class="rcld-sign-block"><div class="rcld-sign-value">${escapeHtml(footerDate)}</div><span class="rcld-sign-label">Date</span></div>
        <div class="rcld-sign-block"><div class="rcld-sign-value">${escapeHtml(footerPlace)}</div><span class="rcld-sign-label">Place</span></div>
        <div class="rcld-sign-block"><div class="rcld-sign-value rcld-sign-line"></div><span class="rcld-sign-label">Student Signature</span></div>
      </footer>
    </section>
  </main>
</body>
</html>`;
}

export function printStudentForm(student) {
  if (!student || typeof window === "undefined") return;
  const html = buildRcldRegistrationFormHtml(student, window.location.origin);

  const iframe = document.createElement("iframe");
  iframe.style.position = "fixed";
  iframe.style.right = "0";
  iframe.style.bottom = "0";
  iframe.style.width = "0";
  iframe.style.height = "0";
  iframe.style.border = "0";
  document.body.appendChild(iframe);

  const doc = iframe.contentWindow.document;
  doc.open();
  doc.write(html);
  doc.close();

  let printed = false;
  const runPrintOnce = () => {
    if (printed) return;
    printed = true;
    iframe.contentWindow.focus();
    iframe.contentWindow.print();
    setTimeout(() => {
      if (iframe.parentNode) document.body.removeChild(iframe);
    }, 600);
  };

  const waitAndPrint = () => {
    const imgs = Array.from(doc.images || []);
    const pending = imgs.filter((img) => !img.complete);
    if (pending.length === 0) {
      setTimeout(runPrintOnce, 150);
      return;
    }
    let done = 0;
    const onSettled = () => {
      done += 1;
      if (done >= pending.length) setTimeout(runPrintOnce, 150);
    };
    pending.forEach((img) => {
      img.addEventListener("load", onSettled, { once: true });
      img.addEventListener("error", onSettled, { once: true });
    });
    setTimeout(runPrintOnce, 3000);
  };

  iframe.onload = waitAndPrint;
  setTimeout(waitAndPrint, 350);
}
