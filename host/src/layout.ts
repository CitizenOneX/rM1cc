// Markdown to pages of rows.
//
// The tablet draws exactly what it is told and never reflows, so wrapping
// and pagination happen here. Rows are a fixed height. Across a row, code,
// tables and list markers sit on the cell grid; prose is set in the
// tablet's proportional font when it has one, measured with `Measure`.

import { Measure, cells, clusters } from "./glyphs.ts";
import { marked } from "marked";
import type { Token, Tokens } from "marked";
import { strips } from "./image.ts";
import type { Bitmap, Strip } from "./image.ts";
import type { Block, Line, Run } from "./proto.ts";

type Style = { b?: boolean; inv?: boolean; u?: boolean; p?: boolean };
/** A word or a single space, in one style. */
type Atom = { s: string; style: Style };



function unescape(s: string): string {
  return s
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");
}

/** Characters the bundled font cannot be relied on to have. */
function plain(s: string): string {
  return s.replaceAll("\t", "    ").replace(/[​-‍️]/g, "");
}

function atomsOf(text: string, style: Style): Atom[] {
  return plain(text)
    .split(/( )/)
    .filter((p) => p !== "")
    .map((s) => ({ s, style }));
}

function inlineAtoms(tokens: Token[] | undefined, style: Style = {}): Atom[] {
  const out: Atom[] = [];
  for (const tok of tokens ?? []) {
    switch (tok.type) {
      case "strong":
        out.push(...inlineAtoms((tok as Tokens.Strong).tokens, { ...style, b: true }));
        break;
      case "em":
        out.push(...inlineAtoms((tok as Tokens.Em).tokens, { ...style, u: true }));
        break;
      case "del":
        out.push(...inlineAtoms((tok as Tokens.Del).tokens, style));
        break;
      case "codespan":
        // In prose, fixed-width type is mark enough. On the grid, where
        // everything is fixed-width, code is inverse (one run per word
        // keeps the box tight).
        out.push(...atomsOf(unescape((tok as Tokens.Codespan).text), style.p ? { ...style, p: false } : { ...style, inv: true }));
        break;
      case "link": {
        const link = tok as Tokens.Link;
        out.push(...inlineAtoms(link.tokens, { ...style, u: true }));
        break;
      }
      case "image":
        out.push(...atomsOf(`[image: ${(tok as Tokens.Image).text}]`, style));
        break;
      case "br":
        out.push({ s: "\n", style });
        break;
      case "text": {
        const t = tok as Tokens.Text;
        if (t.tokens && t.tokens.length > 0) out.push(...inlineAtoms(t.tokens, style));
        else out.push(...atomsOf(unescape(t.text).replaceAll("\n", " "), style));
        break;
      }
      case "escape":
        out.push(...atomsOf((tok as Tokens.Escape).text, style));
        break;
      default:
        if ("text" in tok && typeof tok.text === "string") out.push(...atomsOf(unescape(tok.text), style));
    }
  }
  return out;
}

const sameStyle = (a: Style, b: Style) => !!a.b === !!b.b && !!a.inv === !!b.inv && !!a.u === !!b.u && !!a.p === !!b.p;

function pushRun(line: Line, s: string, style: Style): void {
  const last = line.at(-1);
  if (last && sameStyle(last, style)) last.s += s;
  else line.push({ s, ...style });
}

/**
 * Greedy word wrap to `width` (in `m`'s units). `first` prefixes the first
 * line and `rest` the others (hanging indents, list bullets, quote bars).
 */
function wrap(atoms: Atom[], width: number, first: Run[], rest: Run[], m: Measure): Line[] {
  const lines: Line[] = [];
  const widthOf = (runs: Run[]) => runs.reduce((n, r) => n + m.text(r.s, r), 0);
  let line: Line = first.map((r) => ({ ...r }));
  let used = widthOf(first);
  const restWidth = widthOf(rest);
  let empty = true;
  const newline = () => {
    lines.push(line);
    line = rest.map((r) => ({ ...r }));
    used = restWidth;
    empty = true;
  };
  for (const atom of atoms) {
    if (atom.s === "\n") {
      newline();
      continue;
    }
    if (atom.s === " ") {
      // Spaces never start a line and never push one over the edge.
      const w = m.cluster(" ", atom.style);
      if (!empty && used + w <= width) {
        pushRun(line, " ", atom.style);
        used += w;
      }
      continue;
    }
    let word = clusters(atom.s).map((cl) => ({ cl, w: m.cluster(cl, atom.style) }));
    const total = (w: typeof word) => w.reduce((n, c) => n + c.w, 0);
    if (used + total(word) > width && !empty) newline();
    // A word longer than a whole line is split hard.
    while (used + total(word) > width) {
      let n = 0;
      let w = 0;
      while (n < word.length && used + w + word[n]!.w <= width) w += word[n++]!.w;
      if (n === 0 && used === restWidth) n = 1; // always make progress
      pushRun(line, word.slice(0, n).map((c) => c.cl).join(""), atom.style);
      word = word.slice(n);
      newline();
    }
    pushRun(line, word.map((c) => c.cl).join(""), atom.style);
    used += total(word);
    empty = false;
  }
  if (!empty || lines.length === 0) lines.push(line);
  // Trailing spaces would show as inverse or underlined blanks.
  for (const l of lines) {
    const last = l.at(-1);
    if (last) last.s = last.s.replace(/ +$/, "");
    if (last && last.s === "") l.pop();
  }
  return lines;
}

/** A laid-out row: a line of runs, a full-width rule, or one row of a picture. */
export type Row = { line: Line } | { rule: true } | { strip: Strip };

/** How pictures get on the page: the height of a row in pixels, and a way to load an image named in Markdown. */
export type Pictures = { rowH: number; load(src: string, maxW: number): Bitmap | null };
let pictures: Pictures | null = null;
/** Without this (no tablet yet, or tests) an image is shown as its description. */
export function setPictures(p: Pictures | null): void {
  pictures = p;
}

/**
 * Wrap inline tokens; an image the tablet can show stands on rows of its
 * own between the text around it.
 */
function inlineRows(tokens: Token[], style: Style, width: number, indent: Run[], m: Measure): Row[] {
  const rows: Row[] = [];
  let pending: Token[] = [];
  const flush = () => {
    const atoms = inlineAtoms(pending, style);
    pending = [];
    while (atoms[0]?.s === "\n" || atoms[0]?.s === " ") atoms.shift();
    while (atoms.at(-1)?.s === "\n") atoms.pop();
    if (atoms.length > 0) for (const line of wrap(atoms, width, indent, indent, m)) rows.push({ line });
  };
  for (const tok of tokens) {
    if (tok.type === "image" && pictures) {
      const x = indent.reduce((n, r) => n + cells(r.s), 0) * m.cellW;
      const bm = pictures.load((tok as Tokens.Image).href, width - x);
      if (bm) {
        flush();
        rows.push(...strips(bm, pictures.rowH, x).map((strip) => ({ strip })));
        continue;
      }
    }
    pending.push(tok);
  }
  flush();
  return rows;
}

const text = (s: string, style: Style = {}): Run => ({ s, ...style });

function codeRows(code: Tokens.Code, width: number, indent: Run[]): Row[] {
  const rows: Row[] = [];
  const inner = width - indent.reduce((n, r) => n + cells(r.s), 0) - 2;
  const label = code.lang ? ` ${code.lang} ` : "";
  rows.push({ line: [...indent, text("┌─" + label + "─".repeat(Math.max(0, inner - cells(label))))] });
  for (const raw of plain(code.text).split("\n")) {
    const chars = clusters(raw);
    // Long code lines continue on the next row with a marker, never reflowed.
    for (let i = 0; i === 0 || i < chars.length; i += inner - 1) {
      const piece = chars.slice(i, i + inner - 1).join("");
      rows.push({ line: [...indent, text(i === 0 ? "│ " : "│↪"), text(piece)] });
      if (chars.length === 0) break;
    }
  }
  rows.push({ line: [...indent, text("└" + "─".repeat(inner + 1))] });
  return rows;
}

function tableRows(table: Tokens.Table, width: number, indent: Run[]): Row[] {
  const header = table.header.map((c) => inlineAtoms(c.tokens).map((a) => a.s).join(""));
  const body = table.rows.map((r) => r.map((c) => inlineAtoms(c.tokens).map((a) => a.s).join("")));
  const widths = header.map((h, i) => Math.max(cells(h), ...body.map((r) => cells(r[i] ?? ""))));
  const indentWidth = indent.reduce((n, r) => n + cells(r.s), 0);
  const total = widths.reduce((a, b) => a + b, 0) + 3 * (widths.length - 1);
  const rows: Row[] = [];
  if (indentWidth + total <= width) {
    const fmt = (cols: string[]) => cols.map((c, i) => c + " ".repeat(widths[i]! - cells(c))).join(" │ ").trimEnd();
    rows.push({ line: [...indent, text(fmt(header), { b: true })] });
    rows.push({ line: [...indent, text(widths.map((w) => "─".repeat(w)).join("─┼─"))] });
    for (const r of body) rows.push({ line: [...indent, text(fmt(r))] });
  } else {
    // Too wide for the page: one "header: value" line per cell, per record.
    body.forEach((r, n) => {
      if (n > 0) rows.push({ line: [] });
      r.forEach((cell, i) => {
        const key: Run[] = [...indent, text(`${header[i] ?? ""}: `, { b: true })];
        const pad: Run[] = [...indent, text("  ")];
        for (const line of wrap(atomsOf(cell, {}), width, key, pad, Measure.cells())) rows.push({ line });
      });
    });
  }
  return rows;
}

function blockRows(tokens: Token[], width: number, indent: Run[], m: Measure): Row[] {
  // `width` is in cells (code and tables are laid out on the grid); prose wraps to the same edge in `m`'s units.
  const edge = width * m.cellW;
  const prose: Style = m.proportional ? { p: true } : {};
  const rows: Row[] = [];
  const gap = () => {
    if (rows.length > 0 && !("line" in rows.at(-1)! && (rows.at(-1) as { line: Line }).line.length === 0)) {
      rows.push({ line: [] });
    }
  };
  for (const tok of tokens) {
    switch (tok.type) {
      case "space":
        break;
      case "heading": {
        const h = tok as Tokens.Heading;
        gap();
        const style = { ...prose, b: true, u: h.depth <= 2 };
        for (const line of wrap(inlineAtoms(h.tokens, style), edge, indent, indent, m)) rows.push({ line });
        rows.push({ line: [] });
        break;
      }
      case "paragraph":
        gap();
        rows.push(...inlineRows((tok as Tokens.Paragraph).tokens, prose, edge, indent, m));
        break;
      case "text": {
        // Loose text inside a list item.
        const t = tok as Tokens.Text;
        rows.push(...inlineRows(t.tokens ?? [t], prose, edge, indent, m));
        break;
      }
      case "code":
        gap();
        rows.push(...codeRows(tok as Tokens.Code, width, indent));
        break;
      case "blockquote":
        gap();
        rows.push(...blockRows((tok as Tokens.Blockquote).tokens, width, [...indent, text("▌ ")], m));
        break;
      case "list": {
        const list = tok as Tokens.List;
        if (indent.length === 0) gap();
        list.items.forEach((item, i) => {
          const bullet = list.ordered ? `${Number(list.start || 1) + i}. ` : "• ";
          const hang = " ".repeat(cells(bullet));
          const inner = blockRows(item.tokens, width, [...indent, text(hang)], m);
          // Put the bullet in place of the first row's hanging indent.
          const firstRow = inner.find((r) => "line" in r && r.line.length > 0);
          if (firstRow && "line" in firstRow) {
            const idx = indent.length;
            if (firstRow.line[idx]?.s.startsWith(hang)) {
              firstRow.line[idx] = { ...firstRow.line[idx]!, s: bullet + firstRow.line[idx]!.s.slice(hang.length) };
            } else {
              firstRow.line.splice(idx, 0, text(bullet));
            }
          }
          rows.push(...inner.filter((r, n) => !(n === 0 && "line" in r && r.line.length === 0)));
        });
        break;
      }
      case "hr":
        gap();
        rows.push({ rule: true });
        break;
      case "table":
        gap();
        rows.push(...tableRows(tok as Tokens.Table, width, indent));
        break;
      default:
        if ("text" in tok && typeof tok.text === "string" && tok.text.trim() !== "") {
          gap();
          for (const line of wrap(atomsOf(tok.text, prose), edge, indent, indent, m)) rows.push({ line });
        }
    }
  }
  return rows;
}

/** Lay Markdown out as rows `width` cells wide; with a proportional `m`, prose fills the same width in its own font. */
export function markdownRows(markdown: string, width: number, m: Measure = Measure.cells()): Row[] {
  // `breaks`: a single newline is a line break, as in the terminal, so
  // "one per line" output stays one per line.
  return blockRows(marked.lexer(markdown, { gfm: true, breaks: true }), width, [], m);
}

/** One transcript entry. */
export type Item =
  | { role: "user" | "assistant" | "note"; markdown: string }
  /** A picture the user drew; `markdown` describes it where it cannot be shown. */
  | { role: "picture"; markdown: string; bitmap: Bitmap };

export function transcriptRows(items: Item[], width: number, m: Measure = Measure.cells()): Row[] {
  const rows: Row[] = [];
  for (const item of items) {
    if (rows.length > 0) rows.push({ line: [] });
    if (item.role === "user") {
      const first = [text("❯ ", { b: true })];
      const style = m.proportional ? { b: true, p: true } : { b: true };
      // A prompt can have several lines (pasted, or typed in another client).
      const atoms = item.markdown
        .split(/\n+/)
        .flatMap((l, i) => [...(i > 0 ? [{ s: "\n", style }] : []), ...atomsOf(l, style)]);
      for (const line of wrap(atoms, width * m.cellW, first, [text("  ")], m)) rows.push({ line });
    } else if (item.role === "picture") {
      // Under the prompt it was sent with, in line with its text.
      if (pictures) rows.push(...strips(item.bitmap, pictures.rowH, 2 * m.cellW).map((strip) => ({ strip })));
      else rows.push({ line: [text(`  [${item.markdown}]`)] });
    } else if (item.role === "note") {
      // Notes (tool calls and the like) are one line, cut to fit.
      const chars = clusters(plain(item.markdown.replaceAll("\n", " ")));
      const body = chars.length > width - 2 ? chars.slice(0, width - 3).join("") + "…" : chars.join("");
      rows.push({ line: [text("▸ "), text(body, { u: true })] });
    } else {
      rows.push(...markdownRows(item.markdown, width, m));
    }
  }
  return rows;
}

/**
 * Split rows into pages of `height` rows, dropping blank rows at page tops.
 * A picture that fits on one page is never split across two: the page
 * before it ends early instead.
 */
export function paginate(rows: Row[], height: number): Row[][] {
  const pages: Row[][] = [];
  let page: Row[] = [];
  for (const [i, row] of rows.entries()) {
    if (page.length === 0 && "line" in row && row.line.length === 0) continue;
    if ("strip" in row && page.length > 0 && !("strip" in rows[i - 1]!)) {
      let n = 1;
      while (i + n < rows.length && "strip" in rows[i + n]!) n++;
      if (n <= height && page.length + n > height) {
        pages.push(page);
        page = [];
      }
    }
    page.push(row);
    if (page.length === height) {
      pages.push(page);
      page = [];
    }
  }
  if (page.length > 0 || pages.length === 0) pages.push(page);
  return pages;
}

/** Turn one page of rows into protocol blocks. */
export function pageBlocks(rows: Row[]): Block[] {
  const blocks: Block[] = [];
  let run: { row: number; lines: Line[] } | null = null;
  rows.forEach((row, i) => {
    if ("rule" in row || "strip" in row) {
      blocks.push("rule" in row ? { k: "rule", row: i } : { k: "bits", row: i, ...row.strip });
      run = null;
      return;
    }
    if (!run) {
      run = { row: i, lines: [] };
      blocks.push({ k: "text", col: 0, row: i, lines: run.lines });
    }
    run.lines.push(row.line);
  });
  return blocks;
}
