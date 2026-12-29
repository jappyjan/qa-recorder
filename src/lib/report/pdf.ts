import fontkit from "@pdf-lib/fontkit";
import { PDFDocument, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import { formatTime, parseRegion, type FullIssue, type Session } from "../domain";
import { issueFacts, issueSections } from "./issue-text";

const PAGE = { width: 595.28, height: 841.89, margin: 48 };
const INK = rgb(0.11, 0.14, 0.19);
const SOFT = rgb(0.42, 0.46, 0.51);
const LINE = rgb(0.82, 0.85, 0.87);
const MARK = rgb(0.77, 0.52, 0.12);

export class UnsupportedScriptError extends Error {}

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.replace(/\r/g, "").replace(/\t/g, "  ").split("\n")) {
    let line = "";
    for (let word of paragraph.split(" ")) {
      // A single word wider than the page, such as a long address, is broken up.
      while (font.widthOfTextAtSize(word, size) > width) {
        let end = word.length - 1;
        while (end > 1 && font.widthOfTextAtSize(word.slice(0, end), size) > width) end--;
        if (line) lines.push(line);
        lines.push(word.slice(0, end));
        line = "";
        word = word.slice(end);
      }
      const next = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(next, size) > width) {
        lines.push(line);
        line = word;
      } else line = next;
    }
    lines.push(line);
  }
  return lines;
}

async function loadFont(name: string): Promise<ArrayBuffer> {
  const response = await fetch(`/fonts/${name}`);
  if (!response.ok) throw new Error("The report font could not be loaded");
  return response.arrayBuffer();
}

export async function pdfReport(
  session: Session,
  issues: FullIssue[],
  loadShot: (path: string) => Promise<ArrayBuffer>,
): Promise<Blob> {
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  pdf.setTitle(session.title);
  const regular = await pdf.embedFont(await loadFont("report-Regular.ttf"));
  const bold = await pdf.embedFont(await loadFont("report-Bold.ttf"));

  const known = new Set(regular.getCharacterSet());
  const isLetter = /\p{L}/u;
  /** Drops symbols the font lacks, such as emoji, but refuses text it cannot show at all. */
  const clean = (text: string) =>
    [...text]
      .filter((char) => {
        if (char === "\n" || known.has(char.codePointAt(0) ?? 0)) return true;
        if (isLetter.test(char)) throw new UnsupportedScriptError();
        return false;
      })
      .join("");

  const width = PAGE.width - PAGE.margin * 2;
  let page: PDFPage = pdf.addPage([PAGE.width, PAGE.height]);
  let y = PAGE.height - PAGE.margin;

  const room = (height: number) => {
    if (y - height >= PAGE.margin) return;
    page = pdf.addPage([PAGE.width, PAGE.height]);
    y = PAGE.height - PAGE.margin;
  };
  const write = (text: string, options: { font?: PDFFont; size?: number; soft?: boolean } = {}) => {
    const { font = regular, size = 10, soft = false } = options;
    const leading = size * 1.45;
    for (const line of wrap(clean(text), font, size, width)) {
      room(leading);
      y -= leading;
      page.drawText(line, {
        x: PAGE.margin,
        y: y + leading * 0.28,
        size,
        font,
        color: soft ? SOFT : INK,
      });
    }
  };

  write(session.title, { font: bold, size: 22 });
  write(
    `${new Date(session.created_at).toLocaleString()} · ${formatTime(session.duration_ms)} · ${issues.length} ${issues.length === 1 ? "issue" : "issues"}`,
    { soft: true },
  );
  if (session.brief) {
    y -= 8;
    write(session.brief);
  }
  if (session.summary) {
    y -= 12;
    write("Summary", { font: bold, size: 13 });
    write(session.summary);
  }

  for (const [index, issue] of issues.entries()) {
    y -= 20;
    room(90);
    page.drawLine({
      start: { x: PAGE.margin, y },
      end: { x: PAGE.width - PAGE.margin, y },
      color: LINE,
      thickness: 0.75,
    });
    y -= 10;
    write(`${index + 1}. ${issue.title}`, { font: bold, size: 13 });
    write(issueFacts(issue), { soft: true, size: 9 });
    y -= 4;
    for (const section of issueSections(issue)) {
      if (section.heading) {
        y -= 5;
        room(32);
        write(section.heading, { font: bold, size: 9 });
      }
      write(section.text);
    }
    if (issue.screenshot_path) {
      const image = await pdf.embedJpg(await loadShot(issue.screenshot_path));
      const scale = Math.min(width / image.width, 300 / image.height);
      const size = { width: image.width * scale, height: image.height * scale };
      y -= 10;
      room(size.height);
      y -= size.height;
      page.drawImage(image, { x: PAGE.margin, y, ...size });
      page.drawRectangle({
        x: PAGE.margin,
        y,
        ...size,
        borderColor: LINE,
        borderWidth: 0.75,
      });
      const region = parseRegion(issue.region);
      if (region) {
        page.drawRectangle({
          x: PAGE.margin + region.x * size.width,
          y: y + size.height - (region.y + region.h) * size.height,
          width: region.w * size.width,
          height: region.h * size.height,
          borderColor: MARK,
          borderWidth: 1.75,
        });
      }
    }
  }

  const bytes = await pdf.save();
  return new Blob([bytes as Uint8Array<ArrayBuffer>], { type: "application/pdf" });
}
