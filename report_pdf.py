"""Dependency-free PDF writer for Defence Watch daily price-log reports.

Uses only the Python standard library and the built-in PDF base fonts
(Helvetica / Helvetica-Bold with WinAnsi encoding), so reports can be produced
locally and on Render without installing anything.
"""

from __future__ import annotations

import zlib
from datetime import datetime, timedelta, timezone

IST = timezone(timedelta(hours=5, minutes=30))

PAGE_W = 595.28
PAGE_H = 841.89
LEFT = 42.0
RIGHT = PAGE_W - 42.0
CONTENT_W = RIGHT - LEFT
BOTTOM = PAGE_H - 56.0

INK = (0.090, 0.098, 0.114)
TEXT = (0.137, 0.149, 0.173)
MUTED = (0.373, 0.404, 0.459)
FAINT = (0.400, 0.439, 0.522)
LINE = (0.894, 0.894, 0.875)
BAND = (0.965, 0.965, 0.953)
ROW_ALT = (0.980, 0.980, 0.976)
UP = (0.043, 0.478, 0.294)
DOWN = (0.702, 0.149, 0.118)

# Standard AFM character widths (per 1000 em) for ASCII 32..126.
_HELV = [
    278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
    556, 556, 556, 556, 556, 556, 556, 556, 556, 556,
    278, 278, 584, 584, 584, 556, 1015,
    667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611,
    278, 278, 278, 469, 556, 333,
    556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500,
    334, 260, 334, 584,
]
_HELV_BOLD = [
    278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
    556, 556, 556, 556, 556, 556, 556, 556, 556, 556,
    333, 333, 584, 584, 584, 611, 975,
    722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611,
    333, 278, 333, 584, 556, 333,
    556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500,
    389, 280, 389, 584,
]

assert len(_HELV) == 95 and len(_HELV_BOLD) == 95


def _clean(text: str) -> str:
    """Reduce text to safe printable ASCII for the base PDF fonts."""
    out = []
    for ch in str(text):
        code = ord(ch)
        if 32 <= code <= 126:
            out.append(ch)
        elif ch in "\u2013\u2014\u2212":
            out.append("-")
        elif ch in "\u2018\u2019":
            out.append("'")
        elif ch in "\u201c\u201d":
            out.append('"')
        elif ch == "\u00b7":
            out.append("-")
        else:
            out.append("?")
    return "".join(out)


def _escape(text: str) -> str:
    return _clean(text).replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def _width(text: str, bold: bool, size: float) -> float:
    table = _HELV_BOLD if bold else _HELV
    total = 0
    for ch in _clean(text):
        code = ord(ch)
        total += table[code - 32] if 32 <= code <= 126 else 500
    return total / 1000.0 * size


def wrap_text(text: str, bold: bool, size: float, max_width: float) -> list[str]:
    words = _clean(text).split()
    lines: list[str] = []
    current = ""
    for word in words:
        candidate = (current + " " + word).strip()
        if _width(candidate, bold, size) <= max_width or not current:
            current = candidate
        else:
            lines.append(current)
            current = word
    if current:
        lines.append(current)
    return lines or [""]


def _inr(value, signed: bool = False) -> str:
    if value is None:
        return "-"
    value = round(float(value), 2)
    negative = value < 0
    text = f"{abs(value):.2f}"
    whole, frac = text.split(".")
    if len(whole) > 3:
        last3 = whole[-3:]
        rest = whole[:-3]
        groups: list[str] = []
        while len(rest) > 2:
            groups.insert(0, rest[-2:])
            rest = rest[:-2]
        if rest:
            groups.insert(0, rest)
        whole = ",".join(groups + [last3])
    else:
        whole = whole
    out = f"{whole}.{frac}"
    if negative and value != 0:
        out = "-" + out
    elif signed and value > 0:
        out = "+" + out
    return out


def _pct(value) -> str:
    if value is None:
        return "-"
    value = round(float(value), 2)
    sign = "+" if value > 0 else ("-" if value < 0 else "")
    return f"{sign}{abs(value):.2f}%"


def _int(value) -> str:
    return f"{int(value):,}"


def _ist_time(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000.0, IST).strftime("%H:%M:%S")


class _Doc:
    """Collects PDF page content streams and serialises a valid PDF 1.4 file."""

    def __init__(self) -> None:
        self.pages: list[list[str]] = []
        self.cur: list[str] = []
        self.new_page()

    def new_page(self) -> None:
        self.cur = []
        self.pages.append(self.cur)

    def _fill(self, color) -> None:
        self.cur.append(f"{color[0]:.3f} {color[1]:.3f} {color[2]:.3f} rg")

    def _stroke(self, color) -> None:
        self.cur.append(f"{color[0]:.3f} {color[1]:.3f} {color[2]:.3f} RG")

    def rect(self, x: float, y_top: float, w: float, h: float, fill=None, stroke=None, lw: float = 0.5) -> None:
        y = PAGE_H - y_top - h
        if fill is not None:
            self._fill(fill)
        if stroke is not None:
            self._stroke(stroke)
            self.cur.append(f"{lw:.2f} w")
        self.cur.append(f"{x:.2f} {y:.2f} {w:.2f} {h:.2f} re")
        if fill is not None and stroke is not None:
            self.cur.append("B")
        elif fill is not None:
            self.cur.append("f")
        else:
            self.cur.append("S")

    def line(self, x1: float, y1_top: float, x2: float, y2_top: float, color, lw: float = 0.5) -> None:
        self._stroke(color)
        self.cur.append(f"{lw:.2f} w {x1:.2f} {PAGE_H - y1_top:.2f} m {x2:.2f} {PAGE_H - y2_top:.2f} l S")

    def text(self, x: float, y_top: float, text: str, *, bold: bool = False, size: float = 9.0, color=TEXT, align: str = "left") -> None:
        clean = _clean(text)
        width = _width(clean, bold, size)
        if align == "right":
            x -= width
        elif align == "center":
            x -= width / 2.0
        self._fill(color)
        font = "F2" if bold else "F1"
        self.cur.append(
            f"BT /{font} {size:.2f} Tf {x:.2f} {PAGE_H - y_top:.2f} Td ({_escape(clean)}) Tj ET"
        )

    def build(self) -> bytes:
        page_count = len(self.pages)
        objs: dict[int, bytes] = {
            1: b"<< /Type /Catalog /Pages 2 0 R >>",
            3: b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
            4: b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
        }
        kids: list[str] = []
        for index, commands in enumerate(self.pages):
            page_id = 5 + index * 2
            content_id = page_id + 1
            kids.append(f"{page_id} 0 R")
            raw = "\n".join(commands).encode("latin-1", "replace")
            stream = zlib.compress(raw, 6)
            objs[page_id] = (
                f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {PAGE_W:.2f} {PAGE_H:.2f}] "
                f"/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents {content_id} 0 R >>"
            ).encode("ascii")
            objs[content_id] = (
                b"<< /Length " + str(len(stream)).encode("ascii") + b" /Filter /FlateDecode >>\nstream\n" + stream + b"\nendstream"
            )
        objs[2] = (f"<< /Type /Pages /Kids [{' '.join(kids)}] /Count {page_count} >>").encode("ascii")

        total = max(objs)
        out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
        offsets = [0] * (total + 1)
        for number in range(1, total + 1):
            offsets[number] = len(out)
            out += f"{number} 0 obj\n".encode("ascii")
            out += objs[number]
            out += b"\nendobj\n"
        xref_at = len(out)
        out += f"xref\n0 {total + 1}\n".encode("ascii")
        out += b"0000000000 65535 f \n"
        for number in range(1, total + 1):
            out += f"{offsets[number]:010d} 00000 n \n".encode("ascii")
        out += (
            f"trailer\n<< /Size {total + 1} /Root 1 0 R >>\nstartxref\n{xref_at}\n%%EOF\n"
        ).encode("ascii")
        return bytes(out)


def _fit(text: str, bold: bool, size: float, max_width: float) -> str:
    text = _clean(text)
    if _width(text, bold, size) <= max_width:
        return text
    while text and _width(text + "...", bold, size) > max_width:
        text = text[:-1]
    return text + "..."


def _tone(value):
    if value is None or abs(value) < 0.005:
        return MUTED
    return UP if value > 0 else DOWN


class _ReportBuilder:
    def __init__(self, report: dict) -> None:
        self.report = report
        self.doc = _Doc()
        self.date_str = str(report.get("date", ""))
        try:
            day = datetime.strptime(self.date_str, "%Y-%m-%d")
            self.date_long = day.strftime("%A, %d %B %Y")
            self.date_short = day.strftime("%d %b %Y")
        except ValueError:
            self.date_long = self.date_str
            self.date_short = self.date_str

        generated = report.get("generated_at")
        if not isinstance(generated, datetime):
            generated = datetime.now(IST)
        if generated.tzinfo is None:
            generated = generated.replace(tzinfo=IST)
        self.generated_stamp = generated.astimezone(IST).strftime("%d %b %Y, %H:%M:%S")

        self.companies = list(report.get("companies") or [])
        self.entries = list(report.get("entries") or [])
        self.closing = dict(report.get("closing_prices") or {})
        self.poll_seconds = int(report.get("poll_seconds") or 5)

        self.by_symbol: dict[str, list[dict]] = {c["symbol"]: [] for c in self.companies}
        for entry in self.entries:
            sym = entry.get("symbol")
            if sym in self.by_symbol:
                self.by_symbol[sym].append(entry)
        for rows in self.by_symbol.values():
            rows.sort(key=lambda item: item.get("t", 0))
        self.total_changes = sum(len(rows) for rows in self.by_symbol.values())
        self.y = 0.0

    def _new_page(self) -> None:
        self.doc.new_page()
        d = self.doc
        d.text(LEFT, 34, "DEFENCE WATCH", bold=True, size=8, color=MUTED)
        d.text(RIGHT, 34, f"Daily price log - {self.date_short}", size=8, color=MUTED, align="right")
        d.line(LEFT, 43, RIGHT, 43, LINE, 0.6)
        self.y = 60.0

    def _ensure(self, needed: float) -> None:
        if self.y + needed > BOTTOM:
            self._new_page()

    def _header(self) -> None:
        d = self.doc
        d.text(LEFT, 48, "DEFENCE WATCH", bold=True, size=9, color=INK)
        d.text(RIGHT, 48, "NSE | INR", bold=True, size=8.5, color=MUTED, align="right")
        d.line(LEFT, 58, RIGHT, 58, LINE, 0.7)
        d.text(LEFT, 94, "Daily price log", bold=True, size=25, color=INK)
        d.text(LEFT, 116, self.date_long, size=11.5, color=MUTED)
        plural = "" if self.total_changes == 1 else "s"
        meta = (
            f"Generated {self.generated_stamp} IST | {len(self.companies)} stocks | "
            f"{_int(self.total_changes)} recorded change{plural}"
        )
        d.text(LEFT, 135, meta, size=8.5, color=FAINT)
        self.y = 158.0

    def _summary_row(self, company: dict):
        rows = self.by_symbol.get(company["symbol"], [])
        closing = self.closing.get(company["symbol"])
        if rows:
            first = rows[0].get("prev")
            last = rows[-1].get("price")
            changes = len(rows)
        else:
            first = closing
            last = closing
            changes = 0
        net = pct = None
        if first is not None and last is not None:
            net = last - first
            pct = (net / first * 100.0) if first else None
        return changes, first, last, net, pct

    def _draw_summary(self) -> None:
        d = self.doc
        d.text(LEFT, self.y, "Summary", bold=True, size=11, color=INK)
        self.y += 10
        x_stock = LEFT + 8
        r_changes = LEFT + 235
        r_first = LEFT + 315
        r_last = LEFT + 395
        r_net = LEFT + 468
        r_pct = RIGHT - 8
        header_h, row_h = 20.0, 22.0

        d.rect(LEFT, self.y, CONTENT_W, header_h, fill=BAND)
        hy = self.y + 13.5
        d.text(x_stock, hy, "Stock", bold=True, size=7.5, color=MUTED)
        d.text(r_changes, hy, "Changes", bold=True, size=7.5, color=MUTED, align="right")
        d.text(r_first, hy, "First (INR)", bold=True, size=7.5, color=MUTED, align="right")
        d.text(r_last, hy, "Last (INR)", bold=True, size=7.5, color=MUTED, align="right")
        d.text(r_net, hy, "Net move", bold=True, size=7.5, color=MUTED, align="right")
        d.text(r_pct, hy, "Net %", bold=True, size=7.5, color=MUTED, align="right")
        self.y += header_h

        for index, company in enumerate(self.companies):
            changes, first, last, net, pct = self._summary_row(company)
            if index % 2 == 1:
                d.rect(LEFT, self.y, CONTENT_W, row_h, fill=ROW_ALT)
            base = self.y + 14.2
            code = company["code"]
            d.text(x_stock, base, code, bold=True, size=8.5, color=INK)
            code_w = _width(code, True, 8.5)
            name_x = x_stock + code_w + 7
            name = _fit(company["name"], False, 8, r_changes - name_x - 10)
            d.text(name_x, base, name, size=8, color=MUTED)
            d.text(r_changes, base, _int(changes), bold=True, size=8.5, color=INK, align="right")
            d.text(r_first, base, _inr(first), size=8.5, color=TEXT, align="right")
            d.text(r_last, base, _inr(last), bold=True, size=8.5, color=INK, align="right")
            d.text(r_net, base, _inr(net, signed=True), bold=True, size=8.5, color=_tone(net), align="right")
            d.text(r_pct, base, _pct(pct), bold=True, size=8.5, color=_tone(pct), align="right")
            d.line(LEFT, self.y + row_h, RIGHT, self.y + row_h, LINE, 0.4)
            self.y += row_h

        d.rect(LEFT, self.y, CONTENT_W, 20, fill=BAND)
        d.text(x_stock, self.y + 13.5, "All five stocks", bold=True, size=8, color=INK)
        d.text(r_changes, self.y + 13.5, _int(self.total_changes), bold=True, size=8.5, color=INK, align="right")
        self.y += 26

    def _log_table_header(self) -> None:
        d = self.doc
        header_h = 18.0
        d.rect(LEFT, self.y, CONTENT_W, header_h, fill=BAND)
        hy = self.y + 12.2
        d.text(LEFT + 8, hy, "Time (IST)", bold=True, size=7.5, color=MUTED)
        d.text(LEFT + 300, hy, "Price (INR)", bold=True, size=7.5, color=MUTED, align="right")
        d.text(LEFT + 405, hy, "Change (INR)", bold=True, size=7.5, color=MUTED, align="right")
        d.text(RIGHT - 8, hy, "Change (%)", bold=True, size=7.5, color=MUTED, align="right")
        self.y += header_h

    def _draw_stock_section(self, company: dict) -> None:
        d = self.doc
        rows = self.by_symbol.get(company["symbol"], [])
        needed = 78.0 if rows else 50.0
        self._ensure(needed)
        self.y += 14

        code = company["code"]
        d.text(LEFT, self.y, code, bold=True, size=12, color=INK)
        code_w = _width(code, True, 12)
        d.text(LEFT + code_w + 6, self.y, company["name"], size=9, color=MUTED)
        plural = "" if len(rows) == 1 else "s"
        d.text(RIGHT, self.y, f"{_int(len(rows))} change{plural}", bold=True, size=8, color=MUTED, align="right")
        self.y += 8

        if not rows:
            self._ensure(24)
            d.text(LEFT, self.y + 12, "No price changes recorded for this stock today.", size=8.5, color=FAINT)
            self.y += 26
            return

        self._log_table_header()
        row_h = 17.0
        for index, entry in enumerate(rows):
            if self.y + row_h > BOTTOM:
                self._new_page()
                d.text(LEFT, self.y, f"{code} - {company['name']} (continued)", bold=True, size=9, color=INK)
                self.y += 10
                self._log_table_header()
            if index % 2 == 1:
                d.rect(LEFT, self.y, CONTENT_W, row_h, fill=ROW_ALT)
            base = self.y + 11.6
            price = entry.get("price")
            prev = entry.get("prev")
            delta = pct = None
            if price is not None and prev is not None:
                delta = price - prev
                pct = (delta / prev * 100.0) if prev else None
            tone = _tone(delta)
            d.text(LEFT + 8, base, _ist_time(int(entry.get("t", 0))), size=8.5, color=TEXT)
            d.text(LEFT + 300, base, _inr(price), size=8.5, color=INK, align="right")
            d.text(LEFT + 405, base, _inr(delta, signed=True), bold=True, size=8.5, color=tone, align="right")
            d.text(RIGHT - 8, base, _pct(pct), bold=True, size=8.5, color=tone, align="right")
            d.line(LEFT, self.y + row_h, RIGHT, self.y + row_h, LINE, 0.4)
            self.y += row_h
        self.y += 6

    def _draw_notes(self) -> None:
        d = self.doc
        notes = [
            (
                f"Method: the server polls live NSE quotes every {self.poll_seconds} seconds while the market is open "
                "and reconciles any uncovered minutes against Yahoo Finance 1-minute intraday bars, so every observed "
                "price change for all five stocks is included. Open, high, low and volume are not logged; each row is "
                "the last traded price observed at that second."
            ),
            (
                "Prices are NSE quotes via Yahoo Finance and may be delayed. Times are India Standard Time (IST). "
                "For information only - not investment advice."
            ),
        ]
        lines: list[str] = []
        for note in notes:
            lines.extend(wrap_text(note, False, 7.5, CONTENT_W))
            lines.append("")
        self._ensure(len(lines) * 10.0 + 16)
        self.y += 12
        d.line(LEFT, self.y, RIGHT, self.y, LINE, 0.5)
        self.y += 12
        for line in lines:
            if line:
                d.text(LEFT, self.y, line, size=7.5, color=FAINT)
                self.y += 10.0
            else:
                self.y += 4.0

    def _add_footers(self) -> None:
        saved = self.doc.cur
        total = len(self.doc.pages)
        for index, page in enumerate(self.doc.pages):
            self.doc.cur = page
            self.doc.line(LEFT, PAGE_H - 40, RIGHT, PAGE_H - 40, LINE, 0.5)
            self.doc.text(
                LEFT,
                PAGE_H - 27,
                f"Defence Watch - Daily price log - {self.date_short} - Times IST",
                size=7.5,
                color=FAINT,
            )
            self.doc.text(RIGHT, PAGE_H - 27, f"Page {index + 1} of {total}", size=7.5, color=FAINT, align="right")
        self.doc.cur = saved

    def render(self) -> bytes:
        self._header()
        self._draw_summary()
        if not self.companies:
            self.doc.text(LEFT, self.y + 14, "No companies were configured for this report.", size=9, color=MUTED)
        for company in self.companies:
            self._draw_stock_section(company)
        self._draw_notes()
        self._add_footers()
        return self.doc.build()


def build_price_log_pdf(report: dict) -> bytes:
    """Render a daily price-log report dictionary to PDF bytes."""
    return _ReportBuilder(report).render()
