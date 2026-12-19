#!/usr/bin/env python3
"""
KATIP DergiPark / TR Dizin Sistematik Derleme Makalesi DOCX ve PRISMA 2020 PNG üreticisi.

Kullanım:
  PYTHONUTF8=1 python extensions/docx-export/plugins/dergipark/render_dergipark.py \
      --ir <ir.json> \
      --out <output-dergipark.docx> \
      --prisma-img <output-prisma.png>
"""

from __future__ import annotations

import argparse
import copy
import json
import os
import re
import sys
import unicodedata
import zipfile
from pathlib import Path
from typing import Any

from docx import Document
from docx.enum.section import WD_ORIENT, WD_SECTION
from docx.enum.table import WD_TABLE_ALIGNMENT, WD_ALIGN_VERTICAL
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Inches, Pt, RGBColor
from lxml import etree

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"

# Precomputed OOXML qualified names, Pt cache, and shared colors
_QN_W_W = qn("w:w")
_QN_W_TYPE = qn("w:type")
_QN_W_FILL = qn("w:fill")
_QN_W_VAL = qn("w:val")
_QN_W_SZ = qn("w:sz")
_QN_W_SPACE = qn("w:space")
_QN_W_COLOR = qn("w:color")
_QN_W_FLDCHARTYPE = qn("w:fldCharType")
_QN_XML_SPACE = qn("xml:space")
_QN_W_ID = qn("w:id")
_QN_W_NAME = qn("w:name")
_QN_W_FMT = qn("w:fmt")
_QN_W_TBLBORDERS = qn("w:tblBorders")
_TCMAR_TEMPLATE_CACHE: dict[tuple[int, int, int, int], Any] = {}
_PT_CACHE: dict[float, Pt] = {}


def _pt(size: float) -> Pt:
    cached = _PT_CACHE.get(size)
    if cached is None:
        cached = Pt(size)
        _PT_CACHE[size] = cached
    return cached


_COLOR_NAVY = RGBColor(0x1B, 0x36, 0x5D)
_COLOR_SLATE = RGBColor(0x47, 0x55, 0x69)
_COLOR_TEXT = RGBColor(0x11, 0x18, 0x27)
_COLOR_TITLE = RGBColor(0x0F, 0x17, 0x2A)
_COLOR_H2 = RGBColor(0x2C, 0x3E, 0x50)
_COLOR_H3 = RGBColor(0x33, 0x41, 0x55)

_MPL_CACHE: tuple[Any, Any, Any] | None = None


def _get_matplotlib() -> tuple[Any, Any, Any]:
    """Lazy-import matplotlib Agg backend only when a PRISMA flowchart is actually rendered."""
    global _MPL_CACHE
    if _MPL_CACHE is None:
        import matplotlib

        matplotlib.use("Agg")
        import matplotlib.pyplot as plt
        from matplotlib.patches import FancyArrowPatch, FancyBboxPatch

        _MPL_CACHE = (plt, FancyArrowPatch, FancyBboxPatch)
    return _MPL_CACHE

# ---------------------------------------------------------------------------
# PRISMA 2020 Flowchart (matplotlib Agg, 300 DPI, Türkçe)
# ---------------------------------------------------------------------------


def _draw_box(
    ax: Any,
    cx: float,
    cy: float,
    w: float,
    h: float,
    text: str,
    facecolor: str = "#F4F7FB",
    edgecolor: str = "#1B365D",
    textcolor: str = "#111827",
    fontsize: float = 8.5,
    bold_first_line: bool = False,
) -> None:
    _, _, FancyBboxPatch = _get_matplotlib()
    box = FancyBboxPatch(
        (cx - w / 2.0, cy - h / 2.0),
        w,
        h,
        boxstyle="round,pad=0.012,rounding_size=0.015",
        linewidth=1.2,
        edgecolor=edgecolor,
        facecolor=facecolor,
        zorder=3,
    )
    ax.add_patch(box)

    lines = text.split("\n")
    if bold_first_line and len(lines) > 1:
        ax.text(
            cx,
            cy + h * 0.16,
            lines[0],
            ha="center",
            va="center",
            fontsize=fontsize,
            fontweight="bold",
            color=textcolor,
            family="DejaVu Sans",
            zorder=4,
        )
        ax.text(
            cx,
            cy - h * 0.16,
            "\n".join(lines[1:]),
            ha="center",
            va="center",
            fontsize=fontsize - 0.3,
            color=textcolor,
            family="DejaVu Sans",
            zorder=4,
        )
    else:
        ax.text(
            cx,
            cy,
            text,
            ha="center",
            va="center",
            fontsize=fontsize,
            color=textcolor,
            family="DejaVu Sans",
            linespacing=1.3,
            zorder=4,
        )


def _draw_arrow(
    ax: Any,
    x1: float,
    y1: float,
    x2: float,
    y2: float,
    color: str = "#1B365D",
) -> None:
    _, FancyArrowPatch, _ = _get_matplotlib()
    arrow = FancyArrowPatch(
        (x1, y1),
        (x2, y2),
        arrowstyle="-|>,head_length=5,head_width=3",
        linewidth=1.2,
        color=color,
        zorder=2,
    )
    ax.add_patch(arrow)


def _draw_stage_band(
    ax: Any, y_center: float, height: float, label: str, facecolor: str, edgecolor: str
) -> None:
    _, _, FancyBboxPatch = _get_matplotlib()
    band = FancyBboxPatch(
        (0.015, y_center - height / 2.0),
        0.055,
        height,
        boxstyle="round,pad=0.004,rounding_size=0.01",
        linewidth=1.0,
        edgecolor=edgecolor,
        facecolor=facecolor,
        zorder=2,
    )
    ax.add_patch(band)
    ax.text(
        0.0425,
        y_center,
        label,
        ha="center",
        va="center",
        rotation=90,
        fontsize=9,
        fontweight="bold",
        color="#FFFFFF",
        family="DejaVu Sans",
        zorder=3,
    )


_INT_RE = re.compile(r"-?\d+")


def _safe_int(val: Any, default: int = 0) -> int:
    if val is None or isinstance(val, bool):
        return default
    if isinstance(val, (int, float)):
        return int(val)
    s = str(val).strip()
    if not s:
        return default
    m = _INT_RE.search(s)
    return int(m.group(0)) if m else default


_PRISMA_COUNT_KEYS = (
    "identified",
    "duplicates",
    "screened",
    "excluded_title_abstract",
    "reports_sought",
    "not_retrieved",
    "assessed_fulltext",
    "excluded_fulltext",
    "included_reports",
    "included_studies",
    "awaiting",
    "pending_retrieval",
)


def _has_prisma_counts(prisma: dict[str, Any] | None) -> bool:
    if not isinstance(prisma, dict) or not prisma:
        return False
    return any(_safe_int(prisma.get(key), 0) > 0 for key in _PRISMA_COUNT_KEYS)


def _tr_lower(text: str) -> str:
    return unicodedata.normalize("NFC", text).replace("İ", "i").replace("I", "ı").lower().replace("\u0307", "")


def _fold_tr(text: str) -> str:
    return _tr_lower(text).replace("ı", "i")


def render_prisma_flowchart(prisma: dict[str, Any], out_path: Path) -> None:
    plt, _, _ = _get_matplotlib()
    out_path.parent.mkdir(parents=True, exist_ok=True)

    identified = _safe_int(prisma.get("identified"), 0)
    duplicates = _safe_int(prisma.get("duplicates"), 0)
    screened = _safe_int(prisma.get("screened"), 0)
    excluded_ta = _safe_int(prisma.get("excluded_title_abstract"), 0)
    reports_sought = _safe_int(prisma.get("reports_sought"), 0)
    not_retrieved = _safe_int(prisma.get("not_retrieved"), 0)
    assessed = _safe_int(prisma.get("assessed_fulltext"), 0)
    excluded_ft = _safe_int(prisma.get("excluded_fulltext"), 0)
    included_reports = _safe_int(prisma.get("included_reports"), 0)
    included_studies = _safe_int(prisma.get("included_studies"), 0)
    awaiting = _safe_int(prisma.get("awaiting"), 0)
    pending = _safe_int(prisma.get("pending_retrieval"), 0)

    fig, ax = plt.subplots(figsize=(8.6, 7.2), dpi=300)
    ax.set_xlim(0, 1)
    ax.set_ylim(0, 1)
    ax.axis("off")
    fig.patch.set_facecolor("#FFFFFF")

    # Title bar
    ax.text(
        0.52,
        0.965,
        "PRISMA 2020 Tarama ve Eleme Akış Şeması",
        ha="center",
        va="center",
        fontsize=11.5,
        fontweight="bold",
        color="#1B365D",
        family="DejaVu Sans",
    )

    # Stage bands on the left
    _draw_stage_band(ax, 0.855, 0.12, "Tanımlama", "#1B365D", "#1B365D")
    _draw_stage_band(ax, 0.515, 0.48, "Tarama", "#2B547E", "#2B547E")
    _draw_stage_band(ax, 0.145, 0.17, "Dahil Etme", "#1E6B52", "#1E6B52")

    left_cx = 0.32
    right_cx = 0.76
    main_w = 0.40
    excl_w = 0.36
    box_h = 0.095

    # Row 1: Identification
    y1 = 0.855
    _draw_box(
        ax,
        left_cx,
        y1,
        main_w,
        box_h,
        f"Veritabanlarından tanımlanan kayıtlar\n(n = {identified})",
        facecolor="#EDF3FA",
        edgecolor="#1B365D",
        bold_first_line=False,
    )
    _draw_box(
        ax,
        right_cx,
        y1,
        excl_w,
        box_h,
        f"Eleme öncesi çıkarılan tekrarlar\n(n = {duplicates})",
        facecolor="#FDF2F2",
        edgecolor="#9B2C2C",
        textcolor="#7F1D1D",
    )
    _draw_arrow(ax, left_cx + main_w / 2.0 + 0.012, y1, right_cx - excl_w / 2.0 - 0.012, y1, "#9B2C2C")

    # Row 2: Screened
    y2 = 0.695
    _draw_box(
        ax,
        left_cx,
        y2,
        main_w,
        box_h,
        f"Başlık ve özet düzeyinde taranan\n(n = {screened})",
        facecolor="#F4F7FB",
        edgecolor="#2B547E",
    )
    _draw_box(
        ax,
        right_cx,
        y2,
        excl_w,
        box_h,
        f"Başlık / özet ile dışlanan kayıtlar\n(n = {excluded_ta})",
        facecolor="#FDF2F2",
        edgecolor="#9B2C2C",
        textcolor="#7F1D1D",
    )
    _draw_arrow(ax, left_cx, y1 - box_h / 2.0 - 0.012, left_cx, y2 + box_h / 2.0 + 0.012, "#1B365D")
    _draw_arrow(ax, left_cx + main_w / 2.0 + 0.012, y2, right_cx - excl_w / 2.0 - 0.012, y2, "#9B2C2C")

    # Row 3: Reports sought
    y3 = 0.525
    _draw_box(
        ax,
        left_cx,
        y3,
        main_w,
        box_h,
        f"Tam metin için aranan raporlar\n(n = {reports_sought})",
        facecolor="#F4F7FB",
        edgecolor="#2B547E",
    )
    _draw_box(
        ax,
        right_cx,
        y3,
        excl_w,
        box_h,
        f"Erişilemeyen tam metinler (E9)\n(n = {not_retrieved})",
        facecolor="#FFFBEB",
        edgecolor="#B45309",
        textcolor="#78350F",
    )
    _draw_arrow(ax, left_cx, y2 - box_h / 2.0 - 0.012, left_cx, y3 + box_h / 2.0 + 0.012, "#2B547E")
    _draw_arrow(ax, left_cx + main_w / 2.0 + 0.012, y3, right_cx - excl_w / 2.0 - 0.012, y3, "#B45309")

    # Row 4: Assessed full-text
    y4 = 0.355
    _draw_box(
        ax,
        left_cx,
        y4,
        main_w,
        box_h,
        f"Uygunluk için değerlendirilen tam metin\n(n = {assessed})",
        facecolor="#F4F7FB",
        edgecolor="#2B547E",
    )
    _draw_box(
        ax,
        right_cx,
        y4,
        excl_w,
        box_h,
        f"Tam metin aşamasında dışlananlar\n(n = {excluded_ft})",
        facecolor="#FDF2F2",
        edgecolor="#9B2C2C",
        textcolor="#7F1D1D",
    )
    _draw_arrow(ax, left_cx, y3 - box_h / 2.0 - 0.012, left_cx, y4 + box_h / 2.0 + 0.012, "#2B547E")
    _draw_arrow(ax, left_cx + main_w / 2.0 + 0.012, y4, right_cx - excl_w / 2.0 - 0.012, y4, "#9B2C2C")

    # Row 5: Included
    y5 = 0.145
    _draw_box(
        ax,
        left_cx,
        y5,
        main_w,
        0.125,
        f"Senteze dahil edilen çalışmalar (n = {included_studies})\nDahil edilen toplam raporlar (n = {included_reports})",
        facecolor="#ECFDF5",
        edgecolor="#1E6B52",
        textcolor="#064E3B",
        fontsize=8.8,
        bold_first_line=True,
    )
    _draw_arrow(ax, left_cx, y4 - box_h / 2.0 - 0.012, left_cx, y5 + 0.125 / 2.0 + 0.012, "#1E6B52")

    # Optional status note on bottom right
    status_note = (
        f"Bekleyen sınıflandırma: n = {awaiting}\n"
        f"Erişim bekleyen kayıt: n = {pending}"
    )
    _draw_box(
        ax,
        right_cx,
        y5,
        excl_w,
        0.095,
        status_note,
        facecolor="#F8FAFC",
        edgecolor="#94A3B8",
        textcolor="#475569",
        fontsize=8.0,
    )

    plt.tight_layout(pad=0.3)
    tmp_path = out_path.with_name(f".{out_path.stem}.{os.getpid()}.tmp{out_path.suffix}")
    try:
        fig.savefig(str(tmp_path), format="png", dpi=300, bbox_inches="tight", facecolor="#FFFFFF")
        os.replace(tmp_path, out_path)
    except Exception:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
        raise
    finally:
        plt.close(fig)


# ---------------------------------------------------------------------------
# Inline Markdown & APA 7 Helpers
# ---------------------------------------------------------------------------

_INLINE_TOKEN_RE = re.compile(
    r"(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`|\[[^\]]+\]\([^)]+\))"
)
_CROSS_REF_RE = re.compile(r"(?<![\w])([Tt][Aa][Bb][Ll][Oo]|[Şş][Ee][Kk][iİıI][Ll])\s+(\d+)(?!\d|\.\d)", re.UNICODE)
_HAS_XREF_WORD_RE = re.compile(r"(?:[Tt][Aa][Bb][Ll][Oo]|[Şş][Ee][Kk][iİıI][Ll])\s+\d", re.UNICODE)
_SAFE_BM_SUB_RE = re.compile(r"[^A-Za-z0-9_]")
_SAFE_BM_LEAD_RE = re.compile(r"^[A-Za-z_]")
_HTTP_URL_RE = re.compile(r"^https?://", re.IGNORECASE)
_KW_SPLIT_RE = re.compile(r"[,;]")
_RASTER_EXTS = frozenset({".png", ".jpg", ".jpeg", ".gif", ".bmp"})
_DEFAULT_FONT = "Times New Roman"
_ACTIVE_FONT = _DEFAULT_FONT


def _parse_margins_cm(raw: Any, fallback: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
    if not isinstance(raw, dict):
        return fallback
    vals: list[float] = []
    for idx, key in enumerate(("top", "bottom", "left", "right")):
        v = raw.get(key)
        if isinstance(v, (int, float)) and v > 0:
            vals.append(float(v) / 10.0)
        else:
            vals.append(fallback[idx])
    return (vals[0], vals[1], vals[2], vals[3])


def _extract_profile_layout(ir: dict[str, Any]) -> dict[str, Any]:
    profile = ir.get("profile") if isinstance(ir.get("profile"), dict) else None
    font_name = _DEFAULT_FONT
    body_size_pt = 11.0
    page_w_cm, page_h_cm = 21.0, 29.7
    portrait_margins = (2.5, 2.5, 2.5, 2.5)
    landscape_margins = (2.0, 2.0, 2.0, 2.0)
    if profile:
        raw_font = str(profile.get("fontBody") or "").strip()
        if raw_font:
            font_name = raw_font
        raw_size = profile.get("bodySizePt")
        if isinstance(raw_size, (int, float)) and 8.0 <= float(raw_size) <= 24.0:
            body_size_pt = float(raw_size)
        page_sz = profile.get("pageSize")
        if isinstance(page_sz, dict):
            w_mm, h_mm = page_sz.get("widthMm"), page_sz.get("heightMm")
            if isinstance(w_mm, (int, float)) and w_mm >= 100:
                page_w_cm = float(w_mm) / 10.0
            if isinstance(h_mm, (int, float)) and h_mm >= 100:
                page_h_cm = float(h_mm) / 10.0
        margins = profile.get("marginsMm")
        if isinstance(margins, dict):
            portrait_margins = _parse_margins_cm(margins.get("portrait"), portrait_margins)
            landscape_margins = _parse_margins_cm(margins.get("landscape"), landscape_margins)
    return {
        "font_name": font_name,
        "body_size_pt": body_size_pt,
        "page_w_cm": page_w_cm,
        "page_h_cm": page_h_cm,
        "portrait_margins_cm": portrait_margins,
        "landscape_margins_cm": landscape_margins,
    }


def _apply_section_geometry(
    section,
    page_w_cm: float,
    page_h_cm: float,
    margins_cm: tuple[float, float, float, float],
    landscape: bool,
) -> None:
    if landscape:
        section.orientation = WD_ORIENT.LANDSCAPE
        section.page_width = Cm(max(page_w_cm, page_h_cm))
        section.page_height = Cm(min(page_w_cm, page_h_cm))
    else:
        section.orientation = WD_ORIENT.PORTRAIT
        section.page_width = Cm(min(page_w_cm, page_h_cm))
        section.page_height = Cm(max(page_w_cm, page_h_cm))
    top_cm, bottom_cm, left_cm, right_cm = margins_cm
    section.top_margin = Cm(top_cm)
    section.bottom_margin = Cm(bottom_cm)
    section.left_margin = Cm(left_cm)
    section.right_margin = Cm(right_cm)


def _sanitize_bookmark_id(raw: str) -> str:
    cleaned = _SAFE_BM_SUB_RE.sub("_", (raw or "").strip())
    if cleaned and not _SAFE_BM_LEAD_RE.match(cleaned):
        cleaned = f"b_{cleaned}"
    return (cleaned or "katip_ref")[:40]


def _style_run(
    run,
    font_size: float = 11.0,
    bold: bool = False,
    italic: bool = False,
    base_color: RGBColor | None = None,
) -> None:
    run.font.name = _ACTIVE_FONT
    run.font.size = _pt(font_size)
    if bold:
        run.bold = True
    if italic:
        run.italic = True
    if base_color:
        run.font.color.rgb = base_color


def _append_complex_field(
    paragraph,
    instruction: str,
    fallback_text: str,
    font_size: float = 11.0,
    bold: bool = False,
    italic: bool = False,
    base_color: RGBColor | None = None,
) -> None:
    r_begin = paragraph.add_run()
    _style_run(r_begin, font_size, bold, italic, base_color)
    fld_begin = OxmlElement("w:fldChar")
    fld_begin.set(_QN_W_FLDCHARTYPE, "begin")
    r_begin._r.append(fld_begin)

    r_instr = paragraph.add_run()
    instr = OxmlElement("w:instrText")
    instr.set(_QN_XML_SPACE, "preserve")
    instr.text = f" {instruction.strip()} "
    r_instr._r.append(instr)

    r_sep = paragraph.add_run()
    fld_sep = OxmlElement("w:fldChar")
    fld_sep.set(_QN_W_FLDCHARTYPE, "separate")
    r_sep._r.append(fld_sep)

    r_val = paragraph.add_run(fallback_text)
    _style_run(r_val, font_size, bold, italic, base_color)

    r_end = paragraph.add_run()
    fld_end = OxmlElement("w:fldChar")
    fld_end.set(_QN_W_FLDCHARTYPE, "end")
    r_end._r.append(fld_end)


def _add_plain_with_cross_refs(
    paragraph,
    text: str,
    font_size: float,
    bold: bool,
    italic: bool,
    base_color: RGBColor | None,
    cross_ref_targets: dict[str, dict[int, str]] | None,
) -> None:
    if not text:
        return
    if not text.isascii():
        text = unicodedata.normalize("NFC", text)
    if (
        not cross_ref_targets
        or (not cross_ref_targets.get("tables") and not cross_ref_targets.get("figures"))
        or not _HAS_XREF_WORD_RE.search(text)
    ):
        run = paragraph.add_run(text)
        _style_run(run, font_size, bold, italic, base_color)
        return

    tables_map = cross_ref_targets.get("tables") or {}
    figures_map = cross_ref_targets.get("figures") or {}
    last_idx = 0
    for match in _CROSS_REF_RE.finditer(text):
        is_table = match.group(1)[0] in ("T", "t")
        num = int(match.group(2))
        bookmark_id = tables_map.get(num) if is_table else figures_map.get(num)
        if not bookmark_id:
            continue
        if match.start() > last_idx:
            r_pre = paragraph.add_run(text[last_idx : match.start()])
            _style_run(r_pre, font_size, bold, italic, base_color)
        _append_complex_field(
            paragraph,
            f"REF {_sanitize_bookmark_id(bookmark_id)} \\h",
            match.group(0),
            font_size=font_size,
            bold=bold,
            italic=italic,
            base_color=base_color,
        )
        last_idx = match.end()
    if last_idx < len(text):
        r_tail = paragraph.add_run(text[last_idx:])
        _style_run(r_tail, font_size, bold, italic, base_color)


def _add_bookmarked_caption(
    doc: Document,
    kind: str,
    number: int,
    caption_text: str,
    bookmark_id: str,
    bookmark_seq: list[int],
    alignment,
    keep_with_next: bool,
    space_before: float,
    space_after: float,
) -> None:
    cap = doc.add_paragraph()
    cap.alignment = alignment
    cap.paragraph_format.keep_with_next = keep_with_next
    cap.paragraph_format.space_before = Pt(space_before)
    cap.paragraph_format.space_after = Pt(space_after)

    bm_id_num = bookmark_seq[0]
    bookmark_seq[0] += 1
    safe_name = _sanitize_bookmark_id(bookmark_id)

    bm_start = OxmlElement("w:bookmarkStart")
    bm_start.set(qn("w:id"), str(bm_id_num))
    bm_start.set(qn("w:name"), safe_name)
    cap._p.append(bm_start)

    r_lbl = cap.add_run(f"{kind} ")
    _style_run(r_lbl, font_size=9.5, bold=True)
    _append_complex_field(cap, f"SEQ {kind} \\* ARABIC", str(number), font_size=9.5, bold=True)

    bm_end = OxmlElement("w:bookmarkEnd")
    bm_end.set(qn("w:id"), str(bm_id_num))
    cap._p.append(bm_end)

    clean_caption = (caption_text or "").strip()
    if clean_caption:
        r_txt = cap.add_run(f". {clean_caption}")
        _style_run(r_txt, font_size=9.5, italic=True)


def add_formatted_runs(
    paragraph,
    text: str,
    font_size: float = 11.0,
    base_color: RGBColor | None = None,
    cross_ref_targets: dict[str, dict[int, str]] | None = None,
) -> None:
    """Markdown satır içi biçimlendirmelerini (**kalın**, *italik*, `kod`, [metin](url)) ve Tablo/Şekil REF alanlarını run'lara dönüştürür."""
    if not text:
        return
    if "*" not in text and "`" not in text and "[" not in text:
        _add_plain_with_cross_refs(paragraph, text, font_size, False, False, base_color, cross_ref_targets)
        return
    parts = _INLINE_TOKEN_RE.split(text)
    for part in parts:
        if not part:
            continue
        if part.startswith("**") and part.endswith("**") and len(part) > 4:
            _add_plain_with_cross_refs(paragraph, part[2:-2], font_size, True, False, base_color, cross_ref_targets)
        elif part.startswith("*") and part.endswith("*") and len(part) > 2:
            _add_plain_with_cross_refs(paragraph, part[1:-1], font_size, False, True, base_color, cross_ref_targets)
        elif part.startswith("`") and part.endswith("`") and len(part) > 2:
            run = paragraph.add_run(part[1:-1])
            run.font.name = "Consolas"
            run.font.size = Pt(max(font_size - 1.0, 8.5))
            if base_color:
                run.font.color.rgb = base_color
        elif part.startswith("[") and "](" in part and part.endswith(")"):
            label = part[1 : part.index("](")]
            run = paragraph.add_run(label)
            _style_run(run, font_size, False, False, base_color)
        else:
            _add_plain_with_cross_refs(paragraph, part, font_size, False, False, base_color, cross_ref_targets)


def add_csl_reference_paragraph(doc: Document, ref_text: str) -> None:
    """CSL işlemcisinden gelen kaynakça girdisini asılı girintili paragraf olarak ekler."""
    p = doc.add_paragraph()
    pf = p.paragraph_format
    pf.left_indent = Cm(1.27)
    pf.first_line_indent = Cm(-1.27)
    pf.line_spacing = 1.15
    pf.space_before = Pt(0)
    pf.space_after = Pt(4)
    p.alignment = WD_ALIGN_PARAGRAPH.JUSTIFY
    r = p.add_run(ref_text.strip())
    _style_run(r, font_size=10.0)


def _format_apa_author_list(authors: list[str]) -> str:
    if not authors:
        return "Yazar Bilinmiyor"
    formatted = []
    for raw in authors:
        raw = raw.strip()
        if "," in raw:
            family, given = [x.strip() for x in raw.split(",", 1)]
            initials = " ".join(f"{w[0]}." for w in given.split() if w)
            formatted.append(f"{family}, {initials}" if initials else family)
        else:
            tokens = raw.split()
            if len(tokens) >= 2:
                family = tokens[-1]
                initials = " ".join(f"{w[0]}." for w in tokens[:-1] if w)
                formatted.append(f"{family}, {initials}")
            else:
                formatted.append(raw)
    if len(formatted) == 1:
        return formatted[0]
    if len(formatted) == 2:
        return f"{formatted[0]} & {formatted[1]}"
    return ", ".join(formatted[:-1]) + f", & {formatted[-1]}"


def add_apa_reference_paragraph(doc: Document, source: dict[str, Any]) -> None:
    """APA 7 Türkçe asılı girintili kaynakça paragrafı ekler."""
    p = doc.add_paragraph()
    pf = p.paragraph_format
    pf.left_indent = Cm(1.27)
    pf.first_line_indent = Cm(-1.27)
    pf.line_spacing = 1.15
    pf.space_before = Pt(0)
    pf.space_after = Pt(4)
    p.alignment = WD_ALIGN_PARAGRAPH.JUSTIFY

    authors_str = _format_apa_author_list(source.get("authors") or [])
    year = source.get("year") or "t.y."
    title = (source.get("title") or "Başlıksız Kaynak").strip().rstrip(".")
    venue = (source.get("venue") or "").strip()
    doi = (source.get("doi") or "").strip()
    url = (source.get("url") or "").strip()

    r1 = p.add_run(f"{authors_str} ({year}). {title}. ")
    r1.font.name = _ACTIVE_FONT
    r1.font.size = Pt(10)

    if venue:
        r2 = p.add_run(f"{venue}.")
        r2.italic = True
        r2.font.name = _ACTIVE_FONT
        r2.font.size = Pt(10)

    locator = ""
    if doi:
        locator = doi if doi.startswith("http") else f"https://doi.org/{doi}"
    elif url:
        locator = url

    if locator:
        r3 = p.add_run(f" {locator}")
        r3.font.name = _ACTIVE_FONT
        r3.font.size = Pt(10)


# ---------------------------------------------------------------------------
# OOXML Table & Page Helpers (lxml)
# ---------------------------------------------------------------------------


def _set_cell_shading(cell, fill_hex: str) -> None:
    tc_pr = cell._tc.get_or_add_tcPr()
    shd = OxmlElement("w:shd")
    shd.set(_QN_W_FILL, fill_hex)
    tc_pr.append(shd)


def _set_cell_margins(cell, top: int = 60, bottom: int = 60, left: int = 90, right: int = 90) -> None:
    key = (top, bottom, left, right)
    tpl = _TCMAR_TEMPLATE_CACHE.get(key)
    if tpl is None:
        tpl = OxmlElement("w:tcMar")
        for side, val in (("top", top), ("bottom", bottom), ("left", left), ("right", right)):
            node = OxmlElement(f"w:{side}")
            node.set(_QN_W_W, str(val))
            node.set(_QN_W_TYPE, "dxa")
            tpl.append(node)
        _TCMAR_TEMPLATE_CACHE[key] = tpl
    cell._tc.get_or_add_tcPr().append(copy.deepcopy(tpl))


def _set_cell_bottom_border(cell, sz: str = "6", color: str = "000000") -> None:
    tc_pr = cell._tc.get_or_add_tcPr()
    tc_borders = OxmlElement("w:tcBorders")
    bottom = OxmlElement("w:bottom")
    bottom.set(_QN_W_VAL, "single")
    bottom.set(_QN_W_SZ, sz)
    bottom.set(_QN_W_SPACE, "0")
    bottom.set(_QN_W_COLOR, color)
    tc_borders.append(bottom)
    tc_pr.append(tc_borders)


def apply_booktabs_borders(table) -> None:
    """3-çizgili akademik booktabs tablo kenarlıkları (üst kalın, başlık altı orta, alt kalın; dikey çizgi yok)."""
    tbl_pr = table._tbl.tblPr
    for existing in tbl_pr.findall(_QN_W_TBLBORDERS):
        tbl_pr.remove(existing)

    tbl_borders = OxmlElement("w:tblBorders")
    specs = {
        "top": ("single", "12", "000000"),
        "bottom": ("single", "12", "000000"),
        "left": ("none", "0", "auto"),
        "right": ("none", "0", "auto"),
        "insideH": ("none", "0", "auto"),
        "insideV": ("none", "0", "auto"),
    }
    for edge, (val, sz, color) in specs.items():
        el = OxmlElement(f"w:{edge}")
        el.set(_QN_W_VAL, val)
        if val != "none":
            el.set(_QN_W_SZ, sz)
            el.set(_QN_W_SPACE, "0")
            el.set(_QN_W_COLOR, color)
        tbl_borders.append(el)
    tbl_pr.append(tbl_borders)


def apply_box_borders(table, border_color: str = "2C3E50", fill_hex: str = "F8FAFC") -> None:
    tbl_pr = table._tbl.tblPr
    for existing in tbl_pr.findall(qn("w:tblBorders")):
        tbl_pr.remove(existing)
    tbl_borders = OxmlElement("w:tblBorders")
    for edge in ("top", "bottom", "left", "right"):
        el = OxmlElement(f"w:{edge}")
        el.set(qn("w:val"), "single")
        el.set(qn("w:sz"), "6")
        el.set(qn("w:space"), "0")
        el.set(qn("w:color"), border_color)
        tbl_borders.append(el)
    tbl_pr.append(tbl_borders)
    cell = table.cell(0, 0)
    _set_cell_shading(cell, fill_hex)
    _set_cell_margins(cell, top=120, bottom=120, left=160, right=160)


def mark_row_header_and_cantsplit(row, is_header: bool) -> None:
    tr_pr = row._tr.get_or_add_trPr()
    cant_split = OxmlElement("w:cantSplit")
    tr_pr.append(cant_split)
    if is_header:
        tbl_header = OxmlElement("w:tblHeader")
        tr_pr.append(tbl_header)


def add_page_number_field(paragraph) -> None:
    run = paragraph.add_run()
    run.font.name = _ACTIVE_FONT
    run.font.size = Pt(9.5)
    fld_begin = OxmlElement("w:fldChar")
    fld_begin.set(qn("w:fldCharType"), "begin")
    instr = OxmlElement("w:instrText")
    instr.set(qn("xml:space"), "preserve")
    instr.text = " PAGE "
    fld_sep = OxmlElement("w:fldChar")
    fld_sep.set(qn("w:fldCharType"), "separate")
    fld_end = OxmlElement("w:fldChar")
    fld_end.set(qn("w:fldCharType"), "end")
    run._r.append(fld_begin)
    run._r.append(instr)
    run._r.append(fld_sep)
    run._r.append(fld_end)


def add_bottom_rule_to_paragraph(paragraph, color: str = "CBD5E1", sz: str = "4") -> None:
    p_pr = paragraph._p.get_or_add_pPr()
    p_bdr = OxmlElement("w:pBdr")
    bottom = OxmlElement("w:bottom")
    bottom.set(qn("w:val"), "single")
    bottom.set(qn("w:sz"), sz)
    bottom.set(qn("w:space"), "4")
    bottom.set(qn("w:color"), color)
    p_bdr.append(bottom)
    p_pr.append(p_bdr)


# ---------------------------------------------------------------------------
# Document Builder
# ---------------------------------------------------------------------------


def _configure_styles(doc: Document, font_name: str = _DEFAULT_FONT, body_size_pt: float = 11.0) -> None:
    normal = doc.styles["Normal"]
    normal.font.name = font_name
    normal.font.size = Pt(body_size_pt)
    normal.font.color.rgb = RGBColor(0x11, 0x18, 0x27)
    normal.paragraph_format.line_spacing = 1.15
    normal.paragraph_format.space_before = Pt(0)
    normal.paragraph_format.space_after = Pt(6)
    normal.paragraph_format.alignment = WD_ALIGN_PARAGRAPH.JUSTIFY

    h1 = doc.styles["Heading 1"]
    h1.font.name = font_name
    h1.font.size = Pt(max(12.0, body_size_pt + 1.0))
    h1.font.bold = True
    h1.font.color.rgb = RGBColor(0x1B, 0x36, 0x5D)
    h1.paragraph_format.space_before = Pt(12)
    h1.paragraph_format.space_after = Pt(4)
    h1.paragraph_format.keep_with_next = True
    h1.paragraph_format.alignment = WD_ALIGN_PARAGRAPH.LEFT

    h2 = doc.styles["Heading 2"]
    h2.font.name = font_name
    h2.font.size = Pt(body_size_pt)
    h2.font.bold = True
    h2.font.italic = True
    h2.font.color.rgb = RGBColor(0x2C, 0x3E, 0x50)
    h2.paragraph_format.space_before = Pt(8)
    h2.paragraph_format.space_after = Pt(3)
    h2.paragraph_format.keep_with_next = True
    h2.paragraph_format.alignment = WD_ALIGN_PARAGRAPH.LEFT

    h3 = doc.styles["Heading 3"]
    h3.font.name = font_name
    h3.font.size = Pt(max(10.5, body_size_pt - 0.5))
    h3.font.bold = True
    h3.font.italic = True
    h3.font.color.rgb = RGBColor(0x33, 0x41, 0x55)
    h3.paragraph_format.space_before = Pt(6)
    h3.paragraph_format.space_after = Pt(2)
    h3.paragraph_format.keep_with_next = True
    h3.paragraph_format.alignment = WD_ALIGN_PARAGRAPH.LEFT


def _setup_page_and_headers(
    doc: Document,
    short_title: str,
    page_w_cm: float = 21.0,
    page_h_cm: float = 29.7,
    portrait_margins_cm: tuple[float, float, float, float] = (2.5, 2.5, 2.5, 2.5),
) -> None:
    section = doc.sections[0]
    _apply_section_geometry(section, page_w_cm, page_h_cm, portrait_margins_cm, landscape=False)
    section.different_first_page_header_footer = True

    # Ensure decimal (Arabic) page numbering in sectPr
    sect_pr = section._sectPr
    pg_num = OxmlElement("w:pgNumType")
    pg_num.set(qn("w:fmt"), "decimal")
    sect_pr.append(pg_num)

    # Running header (pages 2+)
    header = section.header
    hp = header.paragraphs[0]
    hp.alignment = WD_ALIGN_PARAGRAPH.RIGHT
    hp.paragraph_format.space_after = Pt(4)
    hr = hp.add_run(short_title)
    hr.font.name = _ACTIVE_FONT
    hr.font.size = Pt(9)
    hr.italic = True
    hr.font.color.rgb = RGBColor(0x47, 0x55, 0x69)
    add_bottom_rule_to_paragraph(hp)

    # Footers (first page and subsequent pages)
    for footer in (section.first_page_footer, section.footer):
        fp = footer.paragraphs[0]
        fp.alignment = WD_ALIGN_PARAGRAPH.CENTER
        fp.paragraph_format.space_before = Pt(4)
        add_page_number_field(fp)


def _add_abstract_box(
    doc: Document,
    heading_label: str,
    body_text: str,
    kw_label: str,
    keywords: list[str],
    box_width_cm: float = 16.0,
) -> None:
    tbl = doc.add_table(rows=1, cols=1)
    tbl.alignment = WD_TABLE_ALIGNMENT.CENTER
    tbl.autofit = False
    tbl.columns[0].width = Cm(box_width_cm)
    apply_box_borders(tbl)
    mark_row_header_and_cantsplit(tbl.rows[0], is_header=False)

    cell = tbl.cell(0, 0)
    p0 = cell.paragraphs[0]
    p0.alignment = WD_ALIGN_PARAGRAPH.LEFT
    p0.paragraph_format.space_before = Pt(0)
    p0.paragraph_format.space_after = Pt(3)
    rh = p0.add_run(heading_label)
    rh.bold = True
    rh.font.name = _ACTIVE_FONT
    rh.font.size = Pt(10)
    rh.font.color.rgb = RGBColor(0x1B, 0x36, 0x5D)

    paras = [p.strip() for p in body_text.split("\n\n") if p.strip()]
    for para_txt in paras:
        bp = cell.add_paragraph()
        bp.alignment = WD_ALIGN_PARAGRAPH.JUSTIFY
        bp.paragraph_format.line_spacing = 1.12
        bp.paragraph_format.space_before = Pt(0)
        bp.paragraph_format.space_after = Pt(4)
        add_formatted_runs(bp, para_txt, font_size=9.5)

    kp = cell.add_paragraph()
    kp.alignment = WD_ALIGN_PARAGRAPH.LEFT
    kp.paragraph_format.line_spacing = 1.12
    kp.paragraph_format.space_before = Pt(2)
    kp.paragraph_format.space_after = Pt(0)
    kl = kp.add_run(f"{kw_label}: ")
    kl.bold = True
    kl.font.name = _ACTIVE_FONT
    kl.font.size = Pt(9.5)
    kv = kp.add_run(", ".join(keywords))
    kv.font.name = _ACTIVE_FONT
    kv.font.size = Pt(9.5)

    spacer = doc.add_paragraph()
    spacer.paragraph_format.space_before = Pt(0)
    spacer.paragraph_format.space_after = Pt(6)


def _add_booktabs_table(
    doc: Document,
    headers: list[str],
    rows: list[list[str]],
    caption_title: str,
    table_num: int,
    bookmark_id: str,
    bookmark_seq: list[int],
    cross_ref_targets: dict[str, dict[int, str]] | None = None,
) -> None:
    # Caption ABOVE table (SEQ Tablo + bookmark)
    _add_bookmarked_caption(
        doc,
        kind="Tablo",
        number=table_num,
        caption_text=caption_title,
        bookmark_id=bookmark_id,
        bookmark_seq=bookmark_seq,
        alignment=WD_ALIGN_PARAGRAPH.LEFT,
        keep_with_next=True,
        space_before=6,
        space_after=3,
    )

    ncols = max(len(headers), 1)
    tbl = doc.add_table(rows=1 + len(rows), cols=ncols)
    tbl.alignment = WD_TABLE_ALIGNMENT.CENTER
    tbl.autofit = True
    apply_booktabs_borders(tbl)

    # Snapshot rows & cache per-row cells once to avoid python-docx O(R*C^2) XML grid traversals.
    all_rows = list(tbl.rows)
    pt0 = _pt(0)
    pt95 = _pt(9.5)

    # Header row
    hdr_row = all_rows[0]
    mark_row_header_and_cantsplit(hdr_row, is_header=True)
    hdr_cells = hdr_row.cells
    for col_idx, htext in enumerate(headers):
        cell = hdr_cells[col_idx]
        cell.vertical_alignment = WD_ALIGN_VERTICAL.CENTER
        _set_cell_shading(cell, "F1F5F9")
        _set_cell_margins(cell, top=60, bottom=60, left=80, right=80)
        _set_cell_bottom_border(cell, sz="6", color="000000")
        p = cell.paragraphs[0]
        p.alignment = WD_ALIGN_PARAGRAPH.LEFT
        pf = p.paragraph_format
        pf.space_before = pt0
        pf.space_after = pt0
        pf.line_spacing = 1.05
        r = p.add_run(htext)
        r.bold = True
        r.font.name = _ACTIVE_FONT
        r.font.size = pt95

    # Body rows: clone prebuilt lxml templates for tcMar/vAlign/pPr/rPr to avoid python-docx per-cell proxy overhead (~15x faster).
    from docx.text.paragraph import Paragraph as _DocxParagraph

    has_xref_targets = bool(cross_ref_targets and (cross_ref_targets.get("tables") or cross_ref_targets.get("figures")))
    body_mar_tpl = _TCMAR_TEMPLATE_CACHE.get((50, 50, 80, 80))
    if body_mar_tpl is None:
        body_mar_tpl = OxmlElement("w:tcMar")
        for side, val_s in (("top", "50"), ("bottom", "50"), ("left", "80"), ("right", "80")):
            node = OxmlElement(f"w:{side}")
            node.set(_QN_W_W, val_s)
            node.set(_QN_W_TYPE, "dxa")
            body_mar_tpl.append(node)
        _TCMAR_TEMPLATE_CACHE[(50, 50, 80, 80)] = body_mar_tpl

    valign_top_tpl = OxmlElement("w:vAlign")
    valign_top_tpl.set(_QN_W_VAL, "top")

    body_ppr_tpl = OxmlElement("w:pPr")
    jc_left = OxmlElement("w:jc")
    jc_left.set(_QN_W_VAL, "left")
    spacing_el = OxmlElement("w:spacing")
    spacing_el.set(qn("w:before"), "0")
    spacing_el.set(qn("w:after"), "0")
    spacing_el.set(qn("w:line"), "252")
    spacing_el.set(qn("w:lineRule"), "auto")
    body_ppr_tpl.append(spacing_el)
    body_ppr_tpl.append(jc_left)

    body_rpr_tpl = OxmlElement("w:rPr")
    rfonts_el = OxmlElement("w:rFonts")
    rfonts_el.set(qn("w:ascii"), _ACTIVE_FONT)
    rfonts_el.set(qn("w:hAnsi"), _ACTIVE_FONT)
    sz_el = OxmlElement("w:sz")
    sz_el.set(_QN_W_VAL, "19")
    sz_cs_el = OxmlElement("w:szCs")
    sz_cs_el.set(_QN_W_VAL, "19")
    body_rpr_tpl.append(rfonts_el)
    body_rpr_tpl.append(sz_el)
    body_rpr_tpl.append(sz_cs_el)

    cant_split_tpl = OxmlElement("w:cantSplit")
    tag_wr = f"{{{W_NS}}}r"
    tag_wt = f"{{{W_NS}}}t"
    deepcopy = copy.deepcopy
    make_el = etree.SubElement

    for row, row_data in zip(all_rows[1:], rows):
        tr = row._tr
        tr.get_or_add_trPr().append(deepcopy(cant_split_tpl))
        tc_list = tr.tc_lst
        row_len = len(row_data)
        for col_idx in range(ncols):
            val = row_data[col_idx] if col_idx < row_len else ""
            tc = tc_list[col_idx]
            tc_pr = tc.get_or_add_tcPr()
            tc_pr.append(deepcopy(body_mar_tpl))
            tc_pr.append(deepcopy(valign_top_tpl))
            p_el = tc.p_lst[0]
            p_el.insert(0, deepcopy(body_ppr_tpl))
            if not val:
                continue
            if (
                "*" not in val
                and "`" not in val
                and "[" not in val
                and "\n" not in val
                and "\t" not in val
                and (not has_xref_targets or not _HAS_XREF_WORD_RE.search(val))
            ):
                r_el = make_el(p_el, tag_wr)
                r_el.append(deepcopy(body_rpr_tpl))
                t_el = make_el(r_el, tag_wt)
                if val[0].isspace() or val[-1].isspace():
                    t_el.set(_QN_XML_SPACE, "preserve")
                t_el.text = val
            else:
                add_formatted_runs(_DocxParagraph(p_el, tbl), val, font_size=9.5, cross_ref_targets=cross_ref_targets)

    sp = doc.add_paragraph()
    sp.paragraph_format.space_before = pt0
    sp.paragraph_format.space_after = _pt(4)


def _resolve_figure_path(image_path: str, ir: dict[str, Any]) -> Path | None:
    raw = (image_path or "").strip()
    if not raw or _HTTP_URL_RE.match(raw):
        return None
    p = Path(raw)
    if p.is_absolute():
        return p if p.is_file() else None
    final_path = (ir.get("paths") or {}).get("final")
    candidates: list[Path] = []
    if final_path:
        candidates.append(Path(final_path).parent / raw)
    candidates.append(Path.cwd() / raw)
    for cand in candidates:
        if cand.is_file():
            return cand
    return None


def _embed_figure_block(
    doc: Document,
    figure_num: int,
    caption_text: str,
    image_path: str,
    bookmark_id: str,
    bookmark_seq: list[int],
    ir: dict[str, Any],
) -> None:
    resolved = _resolve_figure_path(image_path, ir)
    p_img = doc.add_paragraph()
    p_img.alignment = WD_ALIGN_PARAGRAPH.CENTER
    p_img.paragraph_format.keep_with_next = True
    p_img.paragraph_format.space_before = Pt(6)
    p_img.paragraph_format.space_after = Pt(3)

    embedded = False
    if resolved is not None and resolved.suffix.lower() in _RASTER_EXTS:
        try:
            run = p_img.add_run()
            run.add_picture(str(resolved), width=Inches(5.6))
            embedded = True
        except Exception:
            embedded = False

    if not embedded:
        r_ph = p_img.add_run(
            f"[Şekil {figure_num} görsel yer tutucusu{f': {image_path}' if image_path else ''}]"
        )
        _style_run(r_ph, font_size=9.5, italic=True, base_color=RGBColor(0x47, 0x55, 0x69))

    _add_bookmarked_caption(
        doc,
        kind="Şekil",
        number=figure_num,
        caption_text=caption_text,
        bookmark_id=bookmark_id,
        bookmark_seq=bookmark_seq,
        alignment=WD_ALIGN_PARAGRAPH.CENTER,
        keep_with_next=False,
        space_before=0,
        space_after=8,
    )


def _embed_prisma_figure(
    doc: Document,
    prisma_img_path: Path,
    figure_num: int,
    bookmark_id: str,
    bookmark_seq: list[int],
    caption_text: str = "PRISMA 2020 Tarama ve Eleme Akış Şeması",
) -> None:
    p_img = doc.add_paragraph()
    p_img.alignment = WD_ALIGN_PARAGRAPH.CENTER
    p_img.paragraph_format.keep_with_next = True
    p_img.paragraph_format.space_before = Pt(6)
    p_img.paragraph_format.space_after = Pt(3)
    run = p_img.add_run()
    run.add_picture(str(prisma_img_path), width=Inches(5.8))

    # Caption BELOW figure (SEQ Şekil + bookmark)
    _add_bookmarked_caption(
        doc,
        kind="Şekil",
        number=figure_num,
        caption_text=caption_text,
        bookmark_id=bookmark_id,
        bookmark_seq=bookmark_seq,
        alignment=WD_ALIGN_PARAGRAPH.CENTER,
        keep_with_next=False,
        space_before=0,
        space_after=8,
    )


def _derive_abstract_en(ir: dict[str, Any]) -> str:
    if ir.get("abstractEn"):
        return str(ir["abstractEn"]).strip()
    prisma = ir.get("prisma") or {}
    included = prisma.get("included_studies", len(ir.get("sources") or []))
    title = ir.get("title", "Systematic Literature Review")
    if _has_prisma_counts(prisma):
        identified = prisma.get("identified", 0)
        screened = prisma.get("screened", 0)
        return (
            f"This systematic review examines the topic: \"{title}\". "
            f"A structured multi-channel search across academic databases identified {identified} records; "
            f"after duplicate removal, {screened} records were screened at the title/abstract level, "
            f"and {included} primary studies met the inclusion criteria for qualitative synthesis. "
            f"The findings highlight methodological patterns, evidence consistency, and remaining research gaps "
            f"while emphasizing transparent provenance and deterministic verification."
        )
    return (
        f"This review examines the topic: \"{title}\". "
        f"A structured synthesis of {included} cited studies highlights methodological patterns, "
        f"evidence consistency, and remaining research gaps with transparent provenance."
    )


_SKIP_BODY_TITLES = frozenset(
    {
        "yönetici özeti",
        "özet",
        "öz",
        "abstract",
        "kaynakça",
        "program kontrolü",
        "beyanlar",
        "etik beyanı",
        "etik beyani",
        "etik kurul onayı",
        "etik kurul onayi",
    }
)

_LEADING_HEADING_NUM_RE = re.compile(r"^\d+(?:\.\d+)*\.?\s+")
_TR_KW_LINE_RE = re.compile(
    r"^(?:\*\*)?[Aa][Nn][Aa][Hh][Tt][Aa][Rr]\s+(?:[Kk][Ee][Ll][iİıI][Mm][Ee][Ll][Ee][Rr]|[Ss][Öö][Zz][Cc][Üü][Kk][Ll][Ee][Rr])(?::\*\*|\*\*:|:)\s*(.+)$",
    re.UNICODE,
)


def _strip_leading_heading_num(title: str) -> str:
    trimmed = (title or "").strip()
    stripped = _LEADING_HEADING_NUM_RE.sub("", trimmed).strip()
    return stripped if stripped else trimmed


def _extract_tr_abstract_from_sections(raw_sections: list[dict[str, Any]]) -> tuple[str, list[str]]:
    for sec in raw_sections:
        low = _tr_lower((sec.get("title") or "").strip())
        if low not in {"öz", "özet", "yönetici özeti"}:
            continue
        paras: list[str] = []
        kws: list[str] = []
        for blk in sec.get("blocks") or []:
            if blk.get("type") != "paragraph":
                continue
            txt = (blk.get("text") or "").strip()
            if not txt:
                continue
            m = _TR_KW_LINE_RE.match(unicodedata.normalize("NFC", txt))
            if m:
                kws = [k.strip(" .;,*") for k in _KW_SPLIT_RE.split(m.group(1)) if k.strip(" .;,*")]
            else:
                paras.append(txt)
        if paras or kws:
            return "\n\n".join(paras), kws
    return "", []


def _resolve_review_type_labels(metadata: dict[str, Any], has_prisma: bool) -> dict[str, Any]:
    raw_flow = _tr_lower(str(metadata.get("isAkisi") or "")).strip()
    raw_mode = _tr_lower(str(metadata.get("kip") or "")).strip()
    combined = f"{raw_flow} {raw_mode}".strip()

    if any(tok in combined for tok in ("sistemli", "sistematik", "systematic", "meta-analiz", "meta_analiz")):
        return {
            "banner": "SİSTEMATİK DERLEME  |  SYSTEMATIC REVIEW",
            "default_title": "Sistematik Literatür Derlemesi",
            "fallback_abstract_tr": "Bu sistematik derleme, ilgili literatürün çok kanallı tarama ve eleme sonuçlarını sentezlemektedir.",
            "fallback_kw_tr": ["Sistematik Derleme", "Literatür Taraması", "Kanıt Sentezi"],
            "fallback_kw_en": ["Systematic Review", "Literature Screening", "Evidence Synthesis"],
        }
    if any(tok in combined for tok in ("kapsam", "scoping")):
        return {
            "banner": "KAPSAM DERLEMESİ  |  SCOPING REVIEW",
            "default_title": "Kapsam Derlemesi",
            "fallback_abstract_tr": "Bu kapsam derlemesi, ilgili araştırma alanındaki kavramsal sınırları, temel bulguları ve literatür boşluklarını haritalamaktadır.",
            "fallback_kw_tr": ["Kapsam Derlemesi", "Literatür Haritalama", "Kanıt Sentezi"],
            "fallback_kw_en": ["Scoping Review", "Literature Mapping", "Evidence Synthesis"],
        }
    if any(tok in combined for tok in ("derinarastir", "derin araştır", "deep")):
        return {
            "banner": "ARAŞTIRMA SENTEZİ  |  RESEARCH SYNTHESIS",
            "default_title": "Araştırma Sentezi",
            "fallback_abstract_tr": "Bu araştırma sentezi, çok kaynaklı inceleme ve doğrulama süreçleriyle elde edilen kanıtları bütünleştirmektedir.",
            "fallback_kw_tr": ["Araştırma Sentezi", "Kanıt Değerlendirmesi", "Literatür İncelemesi"],
            "fallback_kw_en": ["Research Synthesis", "Evidence Appraisal", "Literature Review"],
        }
    if any(tok in combined for tok in ("hizli", "hızlı", "rapid", "arastir", "araştır")):
        return {
            "banner": "HIZLI İNCELEME  |  RAPID REVIEW",
            "default_title": "Hızlı Literatür İncelemesi",
            "fallback_abstract_tr": "Bu hızlı inceleme, belirlenen araştırma sorusuna ilişkin güncel kanıtları özetlemekte ve doğrulama kayıtlarıyla sunmaktadır.",
            "fallback_kw_tr": ["Hızlı İnceleme", "Literatür Taraması", "Kanıt Sentezi"],
            "fallback_kw_en": ["Rapid Review", "Evidence Summary", "Research Synthesis"],
        }
    if any(tok in combined for tok in ("konu", "narrative", "anlati", "anlatı", "kulliyat", "külliyat", "guncelle", "güncelle")):
        return {
            "banner": "DERLEME  |  NARRATIVE REVIEW",
            "default_title": "Literatür Derlemesi",
            "fallback_abstract_tr": "Bu derleme, ilgili araştırma konusundaki temel çalışmaları, yöntemsel yaklaşımları ve öne çıkan bulguları sentezlemektedir.",
            "fallback_kw_tr": ["Literatür Derlemesi", "Kanıt Sentezi", "Araştırma Özeti"],
            "fallback_kw_en": ["Narrative Review", "Literature Review", "Evidence Synthesis"],
        }
    if any(tok in combined for tok in ("tez", "thesis")):
        return {
            "banner": "TEZ ÇALIŞMASI  |  THESIS MANUSCRIPT",
            "default_title": "Tez Çalışması",
            "fallback_abstract_tr": "Bu çalışma, belirlenen araştırma problemi çerçevesinde yürütülen inceleme ve bulguları sunmaktadır.",
            "fallback_kw_tr": ["Lisansüstü Tez", "Akademik Araştırma", "Kanıt Sentezi"],
            "fallback_kw_en": ["Graduate Thesis", "Academic Research", "Evidence Synthesis"],
        }
    if any(tok in combined for tok in ("taslak", "makale", "article")):
        return {
            "banner": "ARAŞTIRMA MAKALESİ  |  RESEARCH ARTICLE",
            "default_title": "Araştırma Makalesi",
            "fallback_abstract_tr": "Bu çalışma, ele alınan araştırma sorusuna ilişkin yöntemi, bulguları ve tartışmayı sunmaktadır.",
            "fallback_kw_tr": ["Araştırma Makalesi", "Kanıt Sentezi", "Akademik Çalışma"],
            "fallback_kw_en": ["Research Article", "Evidence Synthesis", "Academic Study"],
        }
    if has_prisma:
        return {
            "banner": "SİSTEMATİK DERLEME  |  SYSTEMATIC REVIEW",
            "default_title": "Sistematik Literatür Derlemesi",
            "fallback_abstract_tr": "Bu sistematik derleme, ilgili literatürün çok kanallı tarama ve eleme sonuçlarını sentezlemektedir.",
            "fallback_kw_tr": ["Sistematik Derleme", "Literatür Taraması", "Kanıt Sentezi"],
            "fallback_kw_en": ["Systematic Review", "Literature Screening", "Evidence Synthesis"],
        }
    return {
        "banner": "DERLEME  |  LITERATURE REVIEW",
        "default_title": "Literatür Derlemesi",
        "fallback_abstract_tr": "Bu derleme, ilgili literatürün çok kaynaklı tarama sonuçlarını ve temel bulgularını sentezlemektedir.",
        "fallback_kw_tr": ["Literatür Derlemesi", "Literatür Taraması", "Kanıt Sentezi"],
        "fallback_kw_en": ["Literature Review", "Research Synthesis", "Evidence Synthesis"],
    }


def build_dergipark_docx(
    ir: dict[str, Any],
    out_docx: Path,
    prisma_img: Path,
    *,
    reuse_prisma_img: bool = False,
    strip_metadata: bool = False,
) -> bool:
    global _ACTIVE_FONT
    out_docx.parent.mkdir(parents=True, exist_ok=True)
    prisma_data = ir.get("prisma") or {}
    has_prisma = _has_prisma_counts(prisma_data)
    if has_prisma and not (reuse_prisma_img and prisma_img.is_file()):
        render_prisma_flowchart(prisma_data, prisma_img)

    layout = _extract_profile_layout(ir)
    doc_lang = str(ir.get("locale") or "tr-TR").strip() or "tr-TR"
    page_w_cm: float = layout["page_w_cm"]
    page_h_cm: float = layout["page_h_cm"]
    portrait_margins: tuple[float, float, float, float] = layout["portrait_margins_cm"]
    landscape_margins: tuple[float, float, float, float] = layout["landscape_margins_cm"]
    body_size_pt: float = layout["body_size_pt"]
    box_width_cm = max(page_w_cm - portrait_margins[2] - portrait_margins[3], 10.0)

    _ACTIVE_FONT = layout["font_name"]
    try:
        return _build_dergipark_docx_body(
            ir=ir,
            out_docx=out_docx,
            prisma_img=prisma_img,
            has_prisma=has_prisma,
            doc_lang=doc_lang,
            body_size_pt=body_size_pt,
            page_w_cm=page_w_cm,
            page_h_cm=page_h_cm,
            portrait_margins=portrait_margins,
            landscape_margins=landscape_margins,
            box_width_cm=box_width_cm,
            strip_metadata=strip_metadata,
        )
    finally:
        _ACTIVE_FONT = _DEFAULT_FONT


def _build_dergipark_docx_body(
    ir: dict[str, Any],
    out_docx: Path,
    prisma_img: Path,
    has_prisma: bool,
    doc_lang: str,
    body_size_pt: float,
    page_w_cm: float,
    page_h_cm: float,
    portrait_margins: tuple[float, float, float, float],
    landscape_margins: tuple[float, float, float, float],
    box_width_cm: float,
    strip_metadata: bool = False,
) -> bool:
    doc = Document()
    _configure_styles(doc, font_name=_ACTIVE_FONT, body_size_pt=body_size_pt)

    metadata = ir.get("metadata") or {}
    review_labels = _resolve_review_type_labels(metadata, has_prisma)
    title = ir.get("title") or review_labels["default_title"]
    short_title = title if len(title) <= 68 else title[:65].rstrip() + "…"
    _setup_page_and_headers(doc, short_title, page_w_cm, page_h_cm, portrait_margins)

    # Article Header Block
    p_tag = doc.add_paragraph()
    p_tag.alignment = WD_ALIGN_PARAGRAPH.LEFT
    p_tag.paragraph_format.space_before = Pt(0)
    p_tag.paragraph_format.space_after = Pt(4)
    rt = p_tag.add_run(review_labels["banner"])
    rt.bold = True
    rt.font.name = _ACTIVE_FONT
    rt.font.size = Pt(9)
    rt.font.color.rgb = RGBColor(0x1B, 0x36, 0x5D)

    p_title = doc.add_paragraph()
    p_title.alignment = WD_ALIGN_PARAGRAPH.LEFT
    p_title.paragraph_format.line_spacing = 1.15
    p_title.paragraph_format.space_before = Pt(2)
    p_title.paragraph_format.space_after = Pt(6)
    r_title = p_title.add_run(title)
    r_title.bold = True
    r_title.font.name = _ACTIVE_FONT
    r_title.font.size = Pt(15)
    r_title.font.color.rgb = RGBColor(0x0F, 0x17, 0x2A)

    blind_mask = "[Kör Hakemlik İçin Gizlendi]"
    author_text = blind_mask if strip_metadata else ((metadata.get("yazar") or "").strip() or "KATIP Araştırma Sentezi Çalışma Grubu¹")
    inst_text = blind_mask if strip_metadata else ((metadata.get("kurum") or "").strip() or "Otomatik Literatür Tarama ve Kanıt Sentezi Birimi")
    slug_text = blind_mask if strip_metadata else str(ir.get("slug") or "-")

    p_auth = doc.add_paragraph()
    p_auth.alignment = WD_ALIGN_PARAGRAPH.LEFT
    p_auth.paragraph_format.space_after = Pt(2)
    ra = p_auth.add_run(author_text)
    ra.font.name = _ACTIVE_FONT
    ra.font.size = Pt(10.5)
    ra.bold = True

    p_aff = doc.add_paragraph()
    p_aff.alignment = WD_ALIGN_PARAGRAPH.LEFT
    p_aff.paragraph_format.space_after = Pt(8)
    raf = p_aff.add_run(
        f"¹ {inst_text}  |  "
        f"Profil: {metadata.get('profil', 'Standart')}  |  "
        f"Slug: {slug_text}"
    )
    raf.font.name = _ACTIVE_FONT
    raf.font.size = Pt(9)
    raf.italic = True
    raf.font.color.rgb = RGBColor(0x47, 0x55, 0x69)
    add_bottom_rule_to_paragraph(p_aff, color="1B365D", sz="8")

    raw_sections = ir.get("sections") or []
    sec_abs_tr, sec_kw_tr = _extract_tr_abstract_from_sections(raw_sections)

    # Bordered Öz / Anahtar Kelimeler box
    abstract_tr = (ir.get("abstractTr") or "").strip() or sec_abs_tr
    if not abstract_tr:
        abstract_tr = review_labels["fallback_abstract_tr"]
    kw_tr = ir.get("keywordsTr") or sec_kw_tr or review_labels["fallback_kw_tr"]
    _add_abstract_box(doc, "Öz", abstract_tr, "Anahtar Kelimeler", kw_tr, box_width_cm=box_width_cm)

    # Bordered Abstract / Keywords box
    abstract_en = _derive_abstract_en(ir)
    kw_en = ir.get("keywordsEn") or review_labels["fallback_kw_en"]
    _add_abstract_box(doc, "Abstract", abstract_en, "Keywords", kw_en, box_width_cm=box_width_cm)

    # Body sections (skip Yönetici Özeti, Özet, Öz, Abstract, Kaynakça, Program kontrolü, Beyanlar — handled separately)
    body_sections = [
        sec for sec in raw_sections if _tr_lower((sec.get("title") or "").strip()) not in _SKIP_BODY_TITLES
    ]
    bookmark_seq = [100]
    tables_map: dict[int, str] = {}
    figures_map: dict[int, str] = {}
    for t_entry in ir.get("tables") or []:
        t_num = _safe_int(t_entry.get("number"), 0)
        if t_num > 0 and t_entry.get("bookmarkId"):
            tables_map[t_num] = str(t_entry["bookmarkId"])
    prisma_fig_num: int | None = None
    prisma_fig_bookmark: str | None = None
    prisma_fig_caption = "PRISMA 2020 Tarama ve Eleme Akış Şeması"
    for f_entry in ir.get("figures") or []:
        f_num = _safe_int(f_entry.get("number"), 0)
        if f_num > 0 and f_entry.get("bookmarkId"):
            figures_map[f_num] = str(f_entry["bookmarkId"])
            cap_low = _tr_lower(str(f_entry.get("caption") or ""))
            img_low = _tr_lower(str(f_entry.get("imagePath") or ""))
            if prisma_fig_num is None and ("prisma" in cap_low or "prisma" in img_low):
                prisma_fig_num = f_num
                prisma_fig_bookmark = str(f_entry["bookmarkId"])
                if f_entry.get("caption"):
                    prisma_fig_caption = str(f_entry["caption"])

    # Fallback scan for IRs without pre-populated top-level tables/figures arrays
    scan_t = 0
    scan_f = 0
    for sec in body_sections:
        for blk in sec.get("blocks") or []:
            if blk.get("type") == "table":
                scan_t += 1
                num = _safe_int(blk.get("number"), scan_t) or scan_t
                tables_map.setdefault(num, str(blk.get("bookmarkId") or f"katip_tablo_{num}"))
            elif blk.get("type") == "figure":
                scan_f += 1
                num = _safe_int(blk.get("number"), scan_f) or scan_f
                figures_map.setdefault(num, str(blk.get("bookmarkId") or f"katip_sekil_{num}"))
    if has_prisma and prisma_fig_num is None:
        prisma_fig_num = max(figures_map.keys(), default=0) + 1
        prisma_fig_bookmark = f"katip_sekil_{prisma_fig_num}"
        figures_map.setdefault(prisma_fig_num, prisma_fig_bookmark)
    cross_ref_targets = {"tables": tables_map, "figures": figures_map}

    has_chapters = any((sec.get("level") or 2) == 1 for sec in body_sections)
    sec_num = 0
    sub_num = 0
    table_num = 0
    figure_num = 0
    prisma_embedded = False

    for sec in body_sections:
        sec_title = (sec.get("title") or "").strip()
        clean_sec_title = _strip_leading_heading_num(sec_title)
        lower_title = _tr_lower(sec_title)
        sec_level = sec.get("level") or 2

        if has_chapters and sec_level == 1:
            sec_num += 1
            sub_num = 0
            prefix = f"{sec_num}"
            sub_heading_level = 2
            doc.add_heading(f"{prefix}. {clean_sec_title}", level=1)
        elif has_chapters:
            sub_num += 1
            prefix = f"{sec_num}.{sub_num}" if sec_num > 0 else f"{sub_num}"
            sub_heading_level = 3
            doc.add_heading(f"{prefix}. {clean_sec_title}", level=2)
        else:
            sec_num += 1
            prefix = f"{sec_num}"
            sub_heading_level = 2
            doc.add_heading(f"{prefix}. {clean_sec_title}", level=1)

        blk_sub_num = 0
        for blk in sec.get("blocks") or []:
            btype = blk.get("type")
            if btype == "subheading":
                blk_sub_num += 1
                clean_sub = _strip_leading_heading_num(str(blk.get("text", "")))
                doc.add_heading(f"{prefix}.{blk_sub_num}. {clean_sub}", level=sub_heading_level)
            elif btype == "paragraph":
                p = doc.add_paragraph()
                add_formatted_runs(p, blk.get("text", ""), font_size=body_size_pt, cross_ref_targets=cross_ref_targets)
            elif btype == "list":
                ordered = bool(blk.get("ordered"))
                for idx, item in enumerate(blk.get("items") or [], start=1):
                    p = doc.add_paragraph()
                    p.paragraph_format.left_indent = Cm(0.75)
                    p.paragraph_format.first_line_indent = Cm(-0.35)
                    p.paragraph_format.space_after = Pt(3)
                    prefix_item = f"{idx}. " if ordered else "• "
                    r_pre = p.add_run(prefix_item)
                    r_pre.font.name = _ACTIVE_FONT
                    r_pre.font.size = Pt(body_size_pt)
                    add_formatted_runs(p, item, font_size=body_size_pt, cross_ref_targets=cross_ref_targets)
            elif btype == "callout":
                p = doc.add_paragraph()
                p.paragraph_format.left_indent = Cm(0.5)
                p.paragraph_format.space_after = Pt(4)
                r = p.add_run()
                r.italic = True
                add_formatted_runs(
                    p,
                    blk.get("text", ""),
                    font_size=10.0,
                    base_color=RGBColor(0x47, 0x55, 0x69),
                    cross_ref_targets=cross_ref_targets,
                )
            elif btype == "figure":
                figure_num += 1
                fig_n = _safe_int(blk.get("number"), figure_num) or figure_num
                fig_bm = str(blk.get("bookmarkId") or f"katip_sekil_{fig_n}")
                fig_cap = str(blk.get("caption") or blk.get("altText") or sec_title)
                _embed_figure_block(
                    doc,
                    figure_num=fig_n,
                    caption_text=fig_cap,
                    image_path=str(blk.get("imagePath") or ""),
                    bookmark_id=fig_bm,
                    bookmark_seq=bookmark_seq,
                    ir=ir,
                )
            elif btype == "table":
                table_num += 1
                tbl_n = _safe_int(blk.get("number"), table_num) or table_num
                tbl_bm = str(blk.get("bookmarkId") or f"katip_tablo_{tbl_n}")
                tbl_cap = str(blk.get("caption") or sec_title)
                is_wide = bool(blk.get("wide"))
                if is_wide:
                    land_sec = doc.add_section(WD_SECTION.NEW_PAGE)
                    land_sec.different_first_page_header_footer = False
                    land_sec.header.is_linked_to_previous = True
                    land_sec.footer.is_linked_to_previous = True
                    _apply_section_geometry(land_sec, page_w_cm, page_h_cm, landscape_margins, landscape=True)
                _add_booktabs_table(
                    doc,
                    blk.get("headers") or [],
                    blk.get("rows") or [],
                    caption_title=tbl_cap,
                    table_num=tbl_n,
                    bookmark_id=tbl_bm,
                    bookmark_seq=bookmark_seq,
                    cross_ref_targets=cross_ref_targets,
                )
                if is_wide:
                    port_sec = doc.add_section(WD_SECTION.NEW_PAGE)
                    port_sec.different_first_page_header_footer = False
                    port_sec.header.is_linked_to_previous = True
                    port_sec.footer.is_linked_to_previous = True
                    _apply_section_geometry(port_sec, page_w_cm, page_h_cm, portrait_margins, landscape=False)

        if has_prisma and "prisma" in lower_title and not prisma_embedded:
            _embed_prisma_figure(
                doc,
                prisma_img,
                figure_num=prisma_fig_num or 1,
                bookmark_id=prisma_fig_bookmark or "katip_sekil_1",
                bookmark_seq=bookmark_seq,
                caption_text=prisma_fig_caption,
            )
            prisma_embedded = True

    if has_prisma and not prisma_embedded:
        sec_num += 1
        doc.add_heading(f"{sec_num}. PRISMA 2020 Akış Şeması", level=1)
        _embed_prisma_figure(
            doc,
            prisma_img,
            figure_num=prisma_fig_num or 1,
            bookmark_id=prisma_fig_bookmark or "katip_sekil_1",
            bookmark_seq=bookmark_seq,
            caption_text=prisma_fig_caption,
        )

    # TR Dizin Beyanlar section (explicit author-supplied metadata or honest placeholder)
    sec_num += 1
    doc.add_heading(f"{sec_num}. Beyanlar", level=1)
    if strip_metadata:
        etik_text = blind_mask
        cikar_text = blind_mask
        katki_text = blind_mask
        provenance_text = "Çalışmaya ait tarama sorguları, PRISMA sayıları, kanıt envanteri ve doğrulama kayıtları kör hakemlik kopyasında gizlenmiştir."
    else:
        etik_text = (metadata.get("etikBeyani") or "").strip() or (
            "[YAZAR TARAFINDAN DOLDURULMALIDIR — Etik kurul onay bilgileri veya muafiyet gerekçesi belirtilmedi]"
        )
        cikar_text = (metadata.get("cikarCatismasi") or "").strip() or (
            "[YAZAR TARAFINDAN DOLDURULMALIDIR — Çıkar çatışması beyanı belirtilmedi]"
        )
        katki_text = (metadata.get("yazarKatkisi") or "").strip() or (
            "[YAZAR TARAFINDAN DOLDURULMALIDIR — Yazar katkı oranları belirtilmedi]"
        )
        provenance_text = (
            f"Çalışmaya ait tarama sorguları, PRISMA sayıları, kanıt envanteri ve doğrulama kayıtları `.provenance.md` ve `-verification.md` dosyalarında (slug: {slug_text}) arşivlenmiştir."
        )
    beyanlar = [
        ("Etik Kurul Onayı", etik_text),
        ("Çıkar Çatışması", cikar_text),
        ("Yazar Katkı Oranı", katki_text),
        ("Veri ve Kaynak Kökeni Erişimi", provenance_text),
    ]
    for label, text in beyanlar:
        p = doc.add_paragraph()
        p.paragraph_format.space_after = Pt(4)
        rl = p.add_run(f"{label}: ")
        rl.bold = True
        rl.font.name = _ACTIVE_FONT
        rl.font.size = Pt(10.5)
        rt_b = p.add_run(text)
        rt_b.font.name = _ACTIVE_FONT
        rt_b.font.size = Pt(10.5)

    # Kaynakça (CSL formatted bibliography when available, otherwise APA 7 fallback)
    doc.add_heading("Kaynakça", level=1)
    formatted_bib = ir.get("formattedBibliography") or []
    if formatted_bib:
        for entry in formatted_bib:
            ref_txt = str(entry.get("text") or "").strip() if isinstance(entry, dict) else str(entry).strip()
            if ref_txt:
                add_csl_reference_paragraph(doc, ref_txt)
    else:
        for src in ir.get("sources") or []:
            add_apa_reference_paragraph(doc, src)

    _apply_in_memory_ooxml_settings(doc, lang=doc_lang, strip_metadata=strip_metadata)
    doc.save(str(out_docx))
    return has_prisma


# ---------------------------------------------------------------------------
# OOXML Post-processing (in-memory before doc.save + legacy postprocess_ooxml)
# ---------------------------------------------------------------------------


def _apply_in_memory_ooxml_settings(doc: Document, lang: str = "tr-TR", strip_metadata: bool = False) -> None:
    """word/settings.xml updateFields, word/styles.xml lang ve isteğe bağlı kör hakemlik üstveri temizliğini bellekte uygular."""
    settings_el = doc.settings.element
    existing_uf = settings_el.find(f"{{{W_NS}}}updateFields")
    if existing_uf is None:
        uf = etree.SubElement(settings_el, f"{{{W_NS}}}updateFields")
        uf.set(f"{{{W_NS}}}val", "true")
    else:
        existing_uf.set(f"{{{W_NS}}}val", "true")

    styles_el = doc.styles.element
    doc_defaults = styles_el.find(f"{{{W_NS}}}docDefaults")
    if doc_defaults is None:
        doc_defaults = etree.Element(f"{{{W_NS}}}docDefaults")
        styles_el.insert(0, doc_defaults)
    rpr_def = doc_defaults.find(f"{{{W_NS}}}rPrDefault")
    if rpr_def is None:
        rpr_def = etree.SubElement(doc_defaults, f"{{{W_NS}}}rPrDefault")
    rpr = rpr_def.find(f"{{{W_NS}}}rPr")
    if rpr is None:
        rpr = etree.SubElement(rpr_def, f"{{{W_NS}}}rPr")
    lang_el = rpr.find(f"{{{W_NS}}}lang")
    if lang_el is None:
        lang_el = etree.SubElement(rpr, f"{{{W_NS}}}lang")
    lang_el.set(f"{{{W_NS}}}val", lang)

    if strip_metadata:
        cp = doc.core_properties
        cp.author = ""
        cp.last_modified_by = ""
        cp.comments = ""
        cp.keywords = ""
        pkg = doc.part.package
        if pkg is not None:
            for part in pkg.iter_parts():
                if str(part.partname) == "/docProps/app.xml":
                    blob = part.blob
                    if blob:
                        app_root = etree.fromstring(blob)
                        modified = False
                        for child in app_root:
                            local = etree.QName(child).localname
                            if local in ("Company", "Manager") and (child.text or "").strip():
                                child.text = None
                                modified = True
                        if modified:
                            part._blob = etree.tostring(
                                app_root, xml_declaration=True, encoding="UTF-8", standalone="yes"
                            )
                    break


def postprocess_ooxml(docx_path: Path, lang: str = "tr-TR") -> None:
    """word/settings.xml içine <w:updateFields w:val="true"/> ve word/styles.xml içine tr-TR ekler."""
    tmp_path = docx_path.with_suffix(".tmp.docx")
    with zipfile.ZipFile(docx_path, "r") as zin, zipfile.ZipFile(
        tmp_path, "w", compression=zipfile.ZIP_DEFLATED
    ) as zout:
        for item in zin.infolist():
            data = zin.read(item.filename)
            if item.filename == "word/settings.xml":
                root = etree.fromstring(data)
                existing = root.find(f"{{{W_NS}}}updateFields")
                if existing is None:
                    uf = etree.SubElement(root, f"{{{W_NS}}}updateFields")
                    uf.set(f"{{{W_NS}}}val", "true")
                else:
                    existing.set(f"{{{W_NS}}}val", "true")
                data = etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone="yes")
            elif item.filename == "word/styles.xml":
                root = etree.fromstring(data)
                doc_defaults = root.find(f"{{{W_NS}}}docDefaults")
                if doc_defaults is None:
                    doc_defaults = etree.Element(f"{{{W_NS}}}docDefaults")
                    root.insert(0, doc_defaults)
                rpr_def = doc_defaults.find(f"{{{W_NS}}}rPrDefault")
                if rpr_def is None:
                    rpr_def = etree.SubElement(doc_defaults, f"{{{W_NS}}}rPrDefault")
                rpr = rpr_def.find(f"{{{W_NS}}}rPr")
                if rpr is None:
                    rpr = etree.SubElement(rpr_def, f"{{{W_NS}}}rPr")
                lang_el = rpr.find(f"{{{W_NS}}}lang")
                if lang_el is None:
                    lang_el = etree.SubElement(rpr, f"{{{W_NS}}}lang")
                lang_el.set(f"{{{W_NS}}}val", lang)
                data = etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone="yes")

            zout.writestr(item, data)

    os.replace(tmp_path, docx_path)


def main() -> None:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")

    parser = argparse.ArgumentParser(
        description="KATIP DergiPark / TR Dizin DOCX ve PRISMA 2020 PNG üreticisi"
    )
    parser.add_argument("--ir", required=True, help="KATIP IR JSON dosya yolu")
    parser.add_argument("--out", required=True, help="Çıktı DOCX dosya yolu")
    parser.add_argument("--prisma-img", required=True, help="Çıktı PRISMA PNG dosya yolu")
    parser.add_argument("--blind-ir", required=False, help="İsteğe bağlı kör hakemlik IR JSON dosya yolu")
    parser.add_argument("--blind-out", required=False, help="İsteğe bağlı kör hakemlik çıktı DOCX dosya yolu")
    args = parser.parse_args()
    if bool(args.blind_ir) != bool(args.blind_out):
        parser.error("--blind-ir ve --blind-out bayrakları birlikte belirtilmelidir.")

    ir_path = Path(args.ir)
    out_docx = Path(args.out)
    prisma_img = Path(args.prisma_img)

    with ir_path.open("r", encoding="utf-8") as fh:
        ir = json.load(fh)

    prisma_generated = build_dergipark_docx(ir, out_docx, prisma_img)
    print(f"Generated DOCX: {out_docx} ({out_docx.stat().st_size} bytes)")
    if args.blind_ir and args.blind_out:
        blind_ir_path = Path(args.blind_ir)
        blind_out_docx = Path(args.blind_out)
        with blind_ir_path.open("r", encoding="utf-8") as bfh:
            blind_ir = json.load(bfh)
        build_dergipark_docx(
            blind_ir,
            blind_out_docx,
            prisma_img,
            reuse_prisma_img=prisma_generated,
            strip_metadata=True,
        )
        print(f"Generated blind-review DOCX: {blind_out_docx} ({blind_out_docx.stat().st_size} bytes)")
    if prisma_generated and prisma_img.exists():
        print(f"Generated PRISMA PNG: {prisma_img} ({prisma_img.stat().st_size} bytes)")
    else:
        print("Skipped PRISMA PNG: no PRISMA counts in IR")


if __name__ == "__main__":
    main()
