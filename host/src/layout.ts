// Markdown to pages on a monospaced cell grid.
//
// The tablet draws exactly what it is told and never reflows, so wrapping
// and pagination happen here. Each code point is one cell.

import { cells, clusters } from "./glyphs.ts";
import { marked } from "marked";
import type { Token, Tokens } from "marked";
import type { Block, Line, Run } from "./proto.ts";

type Style = { b?: boolean; inv?: boolean; u?: boolean };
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
        // One unbreakable inverse run per word keeps the box tight.
        out.push(...atomsOf(unescape((tok as Tokens.Codespan).text), { ...style, inv: true }));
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

const sameStyle = (a: Style, b: Style) => !!a.b === !!b.b && !!a.inv === !!b.inv && !!a.u === !!b.u;

function pushRun(line: Line, s: string, style: Style): void {
  const last = line.at(-1);
  if (last && sameStyle(last, style)) last.s += s;
  else line.push({ s, ...style });
}

/**
 * Greedy word wrap. `first` prefixes the first line and `rest` the others
 * (hanging indents, list bullets, quote bars).
 */
function wrap(atoms: Atom[], width: number, first: Run[], rest: Run[]): Line[] {
  const lines: Line[] = [];
  let line: Line = first.map((r) => ({ ...r }));
  let used = first.reduce((n, r) => n + cells(r.s), 0);
  const restWidth = rest.reduce((n, r) => n + cells(r.s), 0);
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
      if (!empty && used < width) {
        pushRun(line, " ", atom.style);
        used += 1;
      }
      continue;
    }
    let word = clusters(atom.s);
    if (used + word.length > width && !empty) newline();
    // A word longer than a whole line is split hard.
    while (used + word.length > width) {
      const room = width - used;
      pushRun(line, word.slice(0, room).join(""), atom.style);
      word = word.slice(room);
      newline();
    }
    pushRun(line, word.join(""), atom.style);
    used += word.length;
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

/** A laid-out row: a line of runs, or a full-width rule. */
export type Row = { line: Line } | { rule: true };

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
        for (const line of wrap(atomsOf(cell, {}), width, key, pad)) rows.push({ line });
      });
    });
  }
  return rows;
}

function blockRows(tokens: Token[], width: number, indent: Run[]): Row[] {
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
        const style = { b: true, u: h.depth <= 2 };
        for (const line of wrap(inlineAtoms(h.tokens, style), width, indent, indent)) rows.push({ line });
        rows.push({ line: [] });
        break;
      }
      case "paragraph":
        gap();
        for (const line of wrap(inlineAtoms((tok as Tokens.Paragraph).tokens), width, indent, indent)) rows.push({ line });
        break;
      case "text": {
        // Loose text inside a list item.
        const t = tok as Tokens.Text;
        for (const line of wrap(inlineAtoms(t.tokens ?? [t]), width, indent, indent)) rows.push({ line });
        break;
      }
      case "code":
        gap();
        rows.push(...codeRows(tok as Tokens.Code, width, indent));
        break;
      case "blockquote":
        gap();
        rows.push(...blockRows((tok as Tokens.Blockquote).tokens, width, [...indent, text("▌ ")]));
        break;
      case "list": {
        const list = tok as Tokens.List;
        if (indent.length === 0) gap();
        list.items.forEach((item, i) => {
          const bullet = list.ordered ? `${Number(list.start || 1) + i}. ` : "• ";
          const hang = " ".repeat(cells(bullet));
          const inner = blockRows(item.tokens, width, [...indent, text(hang)]);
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
          for (const line of wrap(atomsOf(tok.text, {}), width, indent, indent)) rows.push({ line });
        }
    }
  }
  return rows;
}

/** Lay Markdown out as rows `width` cells wide. */
export function markdownRows(markdown: string, width: number): Row[] {
  // `breaks`: a single newline is a line break, as in the terminal, so
  // "one per line" output stays one per line.
  return blockRows(marked.lexer(markdown, { gfm: true, breaks: true }), width, []);
}

/** One transcript entry. */
export type Item = { role: "user" | "assistant" | "note"; markdown: string };

export function transcriptRows(items: Item[], width: number): Row[] {
  const rows: Row[] = [];
  for (const item of items) {
    if (rows.length > 0) rows.push({ line: [] });
    if (item.role === "user") {
      const first = [text("❯ ", { b: true })];
      for (const line of wrap(atomsOf(item.markdown, { b: true }), width, first, [text("  ")])) rows.push({ line });
    } else if (item.role === "note") {
      // Notes (tool calls and the like) are one line, cut to fit.
      const chars = clusters(plain(item.markdown.replaceAll("\n", " ")));
      const body = chars.length > width - 2 ? chars.slice(0, width - 3).join("") + "…" : chars.join("");
      rows.push({ line: [text("▸ "), text(body, { u: true })] });
    } else {
      rows.push(...markdownRows(item.markdown, width));
    }
  }
  return rows;
}

/** Split rows into pages of `height` rows, dropping blank rows at page tops. */
export function paginate(rows: Row[], height: number): Row[][] {
  const pages: Row[][] = [];
  let page: Row[] = [];
  for (const row of rows) {
    if (page.length === 0 && "line" in row && row.line.length === 0) continue;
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
    if ("rule" in row) {
      blocks.push({ k: "rule", row: i });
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
