import PDFDocument from "pdfkit";
import { theme } from "../services/emailTheme.js";

const ensureSpace = (doc, needed = 36) => {
  if (doc.y + needed > 760) {
    doc.addPage();
  }
};

export const generateTestAnalysisPDF = async (reportData) => {
  const { colors } = theme;
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 50, size: "A4" });
    const chunks = [];

    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", (err) => reject(err));

    const {
      course,
      test,
      submissions = [],
      absentees = [],
      flaggedSubmissions = [],
      analytics = {},
    } = reportData;

    const totalMarks = Number(test?.totalMarks) || 0;
    const passedCount = analytics.passedCount || 0;
    const failedCount = analytics.failedCount || 0;
    const cancelledCount = analytics.cancelledCount || 0;
    const flaggedCount = analytics.flaggedCount || flaggedSubmissions.length;
    const missedCount = analytics.missedCount ?? absentees.length;
    const totalEnrolled = analytics.totalEnrolled ?? submissions.length + absentees.length;
    const passRate = analytics.passRate ?? 0;

    // --- BRANDING HEADER ---
    doc.rect(50, 45, 42, 42).fill(colors.primary);
    doc
      .fillColor(colors.primary)
      .font("Helvetica-Bold")
      .fontSize(18)
      .text("iCampus Assessment Report", 104, 48);
    doc
      .font("Helvetica")
      .fontSize(9.5)
      .fillColor(colors.textTint)
      .text(`Compiled: ${new Date().toLocaleString()}`, 104, 71);

    doc.moveTo(50, 102).lineTo(545, 102).stroke(colors.secondary);

    // --- METADATA SECTION BOX ---
    const metaBoxY = 114;
    doc.rect(50, metaBoxY, 495, 86).fill(colors.background);

    const metaY = metaBoxY + 11;
    doc.fillColor(colors.text).font("Helvetica").fontSize(9.5);
    doc.text(
      `Course: ${course?.courseCode || "N/A"} - ${course?.courseTitle || "Untitled"}`,
      64,
      metaY,
    );
    doc.text(`Assessment: ${test?.title || "Untitled Assessment"}`, 64, metaY + 16);
    doc.text(`Lecturer: ${test?.instructorName || "N/A"}`, 64, metaY + 32);
    doc.text(
      `Enrolled: ${totalEnrolled}  |  Submitted: ${submissions.length}  |  Missed: ${missedCount}  |  Flagged: ${flaggedCount}  |  Cancelled: ${cancelledCount}  |  Pass Rate: ${passRate}%`,
      64,
      metaY + 50,
      { width: 470 },
    );

    doc.y = metaBoxY + 104;

    // --- PERFORMANCE METRICS ---
    doc
      .fillColor(colors.text)
      .font("Helvetica-Bold")
      .fontSize(12)
      .text("Performance Metrics", 50, doc.y);
    doc.moveDown(0.5);

    const chartX = 50;
    const barMax = 240;
    const barItems = [
      { label: "Passed", count: passedCount, color: colors.success || "#27ae60" },
      { label: "Failed", count: failedCount, color: colors.danger || "#e74c3c" },
      { label: "Missed", count: missedCount, color: "#7f8c8d" },
      { label: "Cancelled / Flagged", count: flaggedCount, color: "#d35400" },
    ];
    const barDenom = Math.max(1, totalEnrolled, submissions.length);

    barItems.forEach((item) => {
      ensureSpace(doc, 22);
      const y = doc.y;
      const w = Math.max(0, (item.count / barDenom) * barMax);
      doc.rect(chartX, y, barMax, 11).fill("#eef1f5");
      if (w > 0) doc.rect(chartX, y, w, 11).fill(item.color);
      doc
        .fillColor(colors.text)
        .font("Helvetica")
        .fontSize(9)
        .text(`${item.label}: ${item.count}`, chartX + barMax + 10, y + 1);
      doc.y = y + 18;
    });

    // --- TOP PERFORMERS ---
    doc.moveDown(0.8);
    ensureSpace(doc, 60);
    doc
      .fillColor(colors.text)
      .font("Helvetica-Bold")
      .fontSize(12)
      .text("Top Performers", 50, doc.y);
    doc.moveDown(0.4);

    const topPerformers = analytics.topPerformers || [];
    if (topPerformers.length === 0) {
      doc
        .font("Helvetica")
        .fontSize(9.5)
        .fillColor(colors.textTint)
        .text("No top performers available.");
    } else {
      topPerformers.forEach((student, index) => {
        ensureSpace(doc, 18);
        const rankTag = index === 0 ? "1st" : index === 1 ? "2nd" : "3rd";
        const y = doc.y;
        doc
          .fillColor(colors.text)
          .font("Helvetica")
          .fontSize(9.5)
          .text(`${rankTag} - ${student.studentName || "Unknown"}`, 50, y, {
            width: 340,
          });
        doc.text(`Score: ${student.score}/${totalMarks}`, 400, y, {
          width: 145,
          align: "right",
        });
        doc.y = y + 16;
      });
    }

    // --- SUBMISSION BREAKDOWN ---
    doc.moveDown(1);
    ensureSpace(doc, 60);
    doc
      .fillColor(colors.text)
      .font("Helvetica-Bold")
      .fontSize(12)
      .text("Submission Breakdown", 50, doc.y);
    doc.moveDown(0.4);

    const drawSubmissionHeader = () => {
      const tableTop = doc.y;
      doc.font("Helvetica-Bold").fontSize(9).fillColor(colors.textTint);
      doc.text("Matric Number", 50, tableTop, { width: 110 });
      doc.text("Student Name", 165, tableTop, { width: 205 });
      doc.text("Score", 375, tableTop, { width: 75 });
      doc.text("Status", 455, tableTop, { width: 90 });
      doc.y = tableTop + 14;
      doc.moveTo(50, doc.y).lineTo(545, doc.y).stroke(colors.secondary);
      doc.y += 6;
    };

    drawSubmissionHeader();

    submissions.forEach((sub, i) => {
      if (doc.y + 22 > 760) {
        doc.addPage();
        drawSubmissionHeader();
      }
      const rowY = doc.y;
      if (i % 2 === 0) {
        doc.rect(50, rowY - 3, 495, 18).fill(colors.background);
      }

      const isCancelled = !!sub.isCancelled || sub.status === "cancelled";
      const isFlagged = !!sub.isFlagged;
      const statusLabel = isCancelled
        ? "CANCELLED"
        : isFlagged
          ? "FLAGGED"
          : Number(sub.score) >= totalMarks / 2
            ? "PASSED"
            : "FAILED";
      const statusColor = isCancelled
        ? colors.danger || "#c0392b"
        : isFlagged
          ? "#d35400"
          : Number(sub.score) >= totalMarks / 2
            ? colors.success || "#27ae60"
            : colors.danger || "#e74c3c";

      doc.font("Helvetica").fillColor(colors.text).fontSize(8.8);
      doc.text(sub.matricNumber || "N/A", 50, rowY, { width: 110 });
      doc.text(sub.studentName || "Unknown Student", 165, rowY, { width: 205 });
      doc.text(`${sub.score ?? 0} / ${totalMarks}`, 375, rowY, { width: 75 });
      doc
        .font("Helvetica-Bold")
        .fillColor(statusColor)
        .text(statusLabel, 455, rowY, { width: 90 });
      doc.y = rowY + 18;
    });

    // --- CANCELLED & FLAGGED SUBMISSIONS WITH REASONS ---
    if (flaggedSubmissions.length > 0) {
      doc.addPage();
      doc
        .fillColor(colors.danger || "#c0392b")
        .font("Helvetica-Bold")
        .fontSize(14)
        .text("Cancelled & Flagged Submissions (Integrity Review)", 50, 50);
      doc
        .font("Helvetica")
        .fontSize(9.5)
        .fillColor(colors.textTint)
        .text(
          "Includes proctoring violations, identity verification failures, and recorded evidence links.",
          50,
          70,
        );
      doc.y = 92;

      flaggedSubmissions.forEach((sub) => {
        const reasons =
          Array.isArray(sub.flagReasons) && sub.flagReasons.length > 0
            ? sub.flagReasons
            : [sub.cancellationReason || "Flagged during automated proctoring."];
        const proctoring = sub.proctoringData || {};
        const metricsLine = `Strikes: ${proctoring.totalStrikes || 0}  |  Tab switches: ${proctoring.tabSwitchCount || 0}  |  Look-aways: ${proctoring.lookAwayCount || 0}  |  Extra faces: ${proctoring.multipleFaceCount || 0}  |  Identity mismatches: ${proctoring.identityMismatches || 0}`;
        const videoUrl = proctoring.proctoringVideoUrl || sub.proctoringVideoUrl;
        const boxHeight = 64 + reasons.length * 13 + (videoUrl ? 15 : 0);

        ensureSpace(doc, boxHeight + 12);
        const boxY = doc.y;
        const isCancelled = !!sub.isCancelled || sub.status === "cancelled";

        doc
          .rect(50, boxY, 495, boxHeight)
          .fillAndStroke("#fff7f5", isCancelled ? "#c0392b" : "#d35400");

        doc
          .font("Helvetica-Bold")
          .fontSize(10)
          .fillColor(colors.text)
          .text(
            `${sub.studentName || "Unknown Student"} (${sub.matricNumber || "N/A"})`,
            62,
            boxY + 10,
            { width: 350 },
          );
        doc
          .font("Helvetica-Bold")
          .fontSize(9)
          .fillColor(isCancelled ? "#c0392b" : "#d35400")
          .text(isCancelled ? "CANCELLED" : "FLAGGED", 425, boxY + 10, {
            width: 108,
            align: "right",
          });

        let cursorY = boxY + 26;
        doc.font("Helvetica").fontSize(8.5).fillColor(colors.textTint);
        doc.text(
          `Score: ${sub.score ?? 0}/${totalMarks}  |  Status: ${sub.verificationStatus || "Unverified"}`,
          62,
          cursorY,
          { width: 470 },
        );
        cursorY += 14;
        doc.text(metricsLine, 62, cursorY, { width: 470 });
        cursorY += 15;

        doc.font("Helvetica-Bold").fontSize(8.5).fillColor(colors.text);
        doc.text("Reason(s):", 62, cursorY, { width: 65 });
        doc.font("Helvetica").fillColor(colors.text);
        reasons.forEach((reason) => {
          doc.text(`• ${reason}`, 118, cursorY, { width: 412 });
          cursorY += 13;
        });

        if (videoUrl) {
          doc
            .font("Helvetica-Bold")
            .fontSize(8.5)
            .fillColor("#1d4ed8")
            .text("Proctoring Video: ", 62, cursorY + 1, { continued: true });
          doc
            .font("Helvetica")
            .text(videoUrl, { link: videoUrl, underline: true, width: 390 });
        }

        doc.y = boxY + boxHeight + 10;
      });
    }

    // --- ABSENTEES (DID NOT SUBMIT) ---
    if (absentees.length > 0) {
      doc.addPage();
      doc
        .fillColor(colors.danger || "#c0392b")
        .font("Helvetica-Bold")
        .fontSize(14)
        .text("Absentees (Did Not Submit)", 50, 50);
      doc.moveDown(0.6);

      const drawAbsHeader = () => {
        const absTop = doc.y;
        doc.font("Helvetica-Bold").fontSize(9.5).fillColor(colors.textTint);
        doc.text("Matric Number", 50, absTop, { width: 150 });
        doc.text("Student Name", 210, absTop, { width: 320 });
        doc.y = absTop + 15;
        doc.moveTo(50, doc.y).lineTo(545, doc.y).stroke(colors.secondary);
        doc.y += 7;
      };

      drawAbsHeader();

      absentees.forEach((student, i) => {
        if (doc.y + 20 > 760) {
          doc.addPage();
          drawAbsHeader();
        }
        const rowY = doc.y;
        if (i % 2 === 0) {
          doc.rect(50, rowY - 3, 495, 17).fill(colors.background);
        }
        doc.font("Helvetica").fillColor(colors.text).fontSize(9);
        doc.text(student.matricNumber || "N/A", 50, rowY, { width: 150 });
        doc.text(student.studentName || "Unknown Student", 210, rowY, { width: 320 });
        doc.y = rowY + 17;
      });
    }

    doc.end();
  });
};
