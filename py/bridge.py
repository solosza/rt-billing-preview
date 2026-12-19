"""Bridge between the preview page and the rt-billing engine (backlog 488, story S1.3).

Runs inside Pyodide in the browser, and on desktop Python for tests/test_bridge.py.

    await install(base_url)   browser only: loads the vendored packages, each with deps=False
    parse(pdf_bytes)          -> Parsed (summary() gives period, counts, orders, exceptions, findings)
    parse_many(list_of_bytes) -> Parsed for several PDFs of one month (488 round 3, decision W1)
    bill(parsed, excluded=()) -> {month, claim_file_name, lines, review_items, patients,
                                  month_review_count, blocking_count, claim_text, checks}

Round 3 (488 decisions, rt-billing-engine docs/decisions/488-rt-rules.md): bill() checks against the
engine's house tables (CMS facility MUE, the workbook's 162 code pairs), and every review item says
whether it blocks the download (errors and exceptions do, warnings do not), whether a reviewer may
confirm it (the engine's review policy), and which billed lines it can drop (`excluded` re-bills
without those treatments).

Two stubs from the round 1 spike (projects/rt-billing-preview/app-design/spike.md in the workspace):
- pypdfium2: pdfplumber imports it only to draw page images, which the preview never does.
- cryptography.hazmat.primitives.ciphers: importing the real module aborts the wasm runtime. pdfminer
  needs it only to decrypt AES-encrypted PDFs, so the stub raises EncryptedPdfUnsupported when used.

Billing uses an in-memory store (MemoryStore): no SQLCipher, nothing written to disk except the
PDF's own temporary copy, which is deleted as soon as it is read.
"""
from __future__ import annotations

import hashlib
import os
import re
import sys
import tempfile
import types

FACILITY_ID = "PREVIEW"

# Packages from the Pyodide distribution (vendored next to pyodide-lock.json) and wheels from
# site/vendor/wheels. Both lists are filled in from site/vendor/manifest.json by install().
LOCK_PACKAGES = ("pyyaml", "pillow", "charset-normalizer", "micropip")


class EncryptedPdfUnsupported(RuntimeError):
    """The PDF is encrypted; the browser build cannot decrypt it."""


def _module(name: str, **attrs) -> types.ModuleType:
    mod = types.ModuleType(name)
    mod.__dict__.update(attrs)
    mod.__bridge_stub__ = True
    return mod


def _refuse(*_args, **_kwargs):
    raise EncryptedPdfUnsupported(ENCRYPTED_MESSAGE)


class _Refusing:
    """Stands in for Cipher, algorithms.AES and modes.CBC/ECB: any use refuses."""

    def __init__(self, *args, **kwargs):
        _refuse()

    def __getattr__(self, _name):
        return _Refusing


def apply_stubs() -> None:
    """Install the two spike stubs in sys.modules. Must run before pdfplumber is imported."""
    if "pypdfium2" not in sys.modules or not getattr(sys.modules["pypdfium2"], "__bridge_stub__", False):
        sys.modules["pypdfium2"] = _module("pypdfium2", PdfDocument=_refuse, PdfiumError=RuntimeError)
    ciphers = _module("cryptography.hazmat.primitives.ciphers", Cipher=_Refusing,
                      algorithms=_module("algorithms", AES=_Refusing, ARC4=_Refusing),
                      modes=_module("modes", CBC=_Refusing, ECB=_Refusing))
    sys.modules["cryptography.hazmat.primitives.ciphers"] = ciphers
    # pdfminer also imports default_backend; in the browser there is no cryptography package at all,
    # so the parent modules are stubbed too when they are missing.
    try:
        import cryptography.hazmat.backends  # noqa: F401
    except ImportError:
        for name in ("cryptography", "cryptography.hazmat", "cryptography.hazmat.primitives"):
            sys.modules.setdefault(name, _module(name))
        sys.modules["cryptography.hazmat.backends"] = _module("cryptography.hazmat.backends",
                                                              default_backend=lambda: None)
    primitives = sys.modules.get("cryptography.hazmat.primitives")
    if primitives is not None:
        primitives.ciphers = ciphers


async def install(base_url: str, manifest: dict) -> None:
    """Browser only. Load the Pyodide-distribution packages, then the vendored wheels with deps=False
    (the engine wheel declares desktop-only dependencies such as sqlcipher3 and fastapi)."""
    import pyodide_js  # only exists inside Pyodide

    names = [p["name"] for p in manifest.get("lock_packages", ())] or list(LOCK_PACKAGES)
    await pyodide_js.loadPackage(names)
    import micropip

    base = base_url.rstrip("/")
    urls = [f"{base}/wheels/{w['file']}" for w in manifest["wheels"]]
    await micropip.install(urls, deps=False)
    apply_stubs()


class Parsed:
    """What parse() read from one PDF. `result` is the engine's IngestResult."""

    def __init__(self, result):
        self.result = result

    @property
    def month(self) -> str:
        y, m = self.result.period
        return f"{y:04d}-{m:02d}"

    def summary(self) -> dict:
        r = self.result
        return {
            "period": self.month,
            "patients": len(r.patients),
            "treatments": len(r.treatments),
            "orders": [{"order_key": o.order_key, "mrn": o.mrn, "order_text": o.order_text} for o in r.orders],
            "exceptions": [_exception(e) for e in r.exceptions],
            "findings": [_finding(f) for f in r.findings],
        }


class MemoryStore:
    """The month's orders and treatments held in memory: the browser stand-in for the encrypted store."""

    def __init__(self, parsed: Parsed):
        self._orders = list(parsed.result.orders)
        self._treatments = list(parsed.result.treatments)

    def orders(self):
        return list(self._orders)

    def current_treatments(self):
        return list(self._treatments)


ENCRYPTED_MESSAGE = "This PDF is encrypted. The preview cannot read encrypted PDFs."


def check_not_encrypted(data: bytes) -> None:
    """Story S1.4: refuse any PDF whose trailer has an /Encrypt dictionary, password or not, before
    the engine sees it. Raises EncryptedPdfUnsupported; an unreadable PDF is left for ingest() to report."""
    from io import BytesIO

    from pdfminer.pdfdocument import PDFDocument, PDFEncryptionError, PDFPasswordIncorrect
    from pdfminer.pdfparser import PDFParser

    try:
        doc = PDFDocument(PDFParser(BytesIO(data)))
    except (PDFPasswordIncorrect, PDFEncryptionError, EncryptedPdfUnsupported) as exc:
        raise EncryptedPdfUnsupported(ENCRYPTED_MESSAGE) from exc
    except Exception:  # not a readable PDF at all: ingest() gives the engine's own error
        return
    if getattr(doc, "encryption", None):
        raise EncryptedPdfUnsupported(ENCRYPTED_MESSAGE)


def _bytes(item) -> bytes:
    """A PDF's bytes from a JS Uint8Array (via to_py), a memoryview or bytes."""
    return bytes(item.to_py() if hasattr(item, "to_py") else item)


def parse(pdf_bytes) -> Parsed:
    """Run the engine's ingest() on one PDF given as bytes (a JS Uint8Array is converted first).
    An encrypted PDF raises EncryptedPdfUnsupported and nothing is parsed or billed."""
    return parse_many([pdf_bytes])


def parse_many(pdfs) -> Parsed:
    """Run ingest() on several PDFs of one month (a JS array of Uint8Arrays is converted first). The engine
    merges them by resident and order, and refuses files from two different months (IngestError).
    Any encrypted file refuses the whole set before the engine reads anything."""
    apply_stubs()
    if hasattr(pdfs, "to_py"):
        pdfs = pdfs.to_py()
    datas = [_bytes(p) for p in pdfs]
    if not datas:
        raise ValueError("No PDF was given.")
    for data in datas:
        check_not_encrypted(data)
    from rt_billing.ingest.pipeline import ingest

    paths = []
    try:
        for data in datas:
            fd, path = tempfile.mkstemp(suffix=".pdf")
            paths.append(path)
            with os.fdopen(fd, "wb") as fh:
                fh.write(data)
        return Parsed(ingest(paths, FACILITY_ID))
    finally:
        for path in paths:
            os.unlink(path)


def bill(parsed: Parsed, excluded=()) -> dict:
    """Bill the parsed month: engine.prepare over the in-memory store with the house check tables, plus the
    parser's own findings, rendered with the claim writer's store-free _render. `excluded` (treatment ids)
    are lines a reviewer dropped: the engine leaves them unbilled as review:removed (session.prepare_month
    does the same with stored decisions)."""
    from rt_billing.checks.framework import _key as finding_sort_key
    from datetime import date

    from rt_billing.claim.spec import load_spec
    from rt_billing.claim.writer import _render, default_file_name
    from rt_billing.engine import prepare
    from rt_billing.house import HOUSE_QUARTER, house_context

    if hasattr(excluded, "to_py"):
        excluded = excluded.to_py()
    excluded = frozenset(str(t) for t in (excluded or ()))
    store = MemoryStore(parsed)
    result = parsed.result
    batch = prepare(store.orders(), store.current_treatments(), house_context(), result.diagnoses,
                    excluded=excluded)
    billed = {t for ln in batch.lines for t in ln.treatment_ids}
    parser = [f for f in result.findings if f.mrn is None or set(f.refs) & billed]
    findings = sorted({finding_sort_key(f): f for f in (*batch.findings, *parser)}.values(), key=finding_sort_key)
    spec = load_spec()
    claim_text = "".join(r + spec.terminator for r in _render(batch.lines, spec))
    times = {t.treatment_id: t for t in result.treatments}
    lines = [_line(ln, times) for ln in sorted(batch.lines, key=lambda ln: (ln.mrn, ln.service_date, ln.code))]
    _split_times(lines)
    review_items = ([review_finding(f, batch.lines) for f in findings]
                    + [review_exception(e) for e in (*result.exceptions, *batch.exceptions)])
    dropped = [_dropped(t, times) for t in sorted(excluded) if t in times]
    y, m = result.period
    return {
        "month": parsed.month,
        "claim_file_name": default_file_name(date(y, m, 1), FACILITY_ID, spec),
        "lines": lines,
        "review_items": review_items,
        "patients": by_patient(result.patients, lines, review_items),
        "month_review_count": sum(1 for i in review_items if not i.get("mrn")),
        "blocking_count": sum(1 for i in review_items if i["blocking"]),
        "dropped": dropped,
        "checks": {"tables": HOUSE_QUARTER,
                   "mue": "CMS facility outpatient MUE (2026 Q4), 94640 house limit 4",
                   "pairs": "the workbook's 162 code pairs (CMS PTP files not loaded)"},
        "claim_text": claim_text,
    }


def _item_id(*parts) -> str:
    return hashlib.sha1("|".join(str(p) for p in parts).encode("utf-8")).hexdigest()[:16]


def review_finding(f, lines) -> dict:
    """A finding as a review item. Errors block the download until a reviewer confirms them (if the engine's
    review policy allows) or drops the lines they point at; warnings never block."""
    from rt_billing.review.policy import blocking_rule

    item = {"type": "finding", **_finding(f)}
    refs = set(f.refs)
    drops = {}
    for ln in lines:
        hit = refs & set(ln.treatment_ids)
        if hit and ln.mrn == f.mrn:
            drops.setdefault(ln.code, set()).update(ln.treatment_ids)
    rule = blocking_rule(f.rule_id, f.refs)
    item.update(id=_item_id("finding", f.rule_id, f.mrn, f.code, f.service_date, f.message, *sorted(f.refs)),
                blocking=f.severity == "error", confirmable=rule is None,
                why_not_confirmable=rule.why if rule else None,
                drop_options=[{"code": c, "treatment_ids": sorted(ids)} for c, ids in sorted(drops.items())])
    return item


def review_exception(e) -> dict:
    """An exception (something the engine could not bill or read) as a review item. It blocks until a
    reviewer notes it; nothing of it is billed either way, so there is nothing to drop."""
    item = {"type": "exception", **_exception(e)}
    item.update(id=_item_id("exception", e.kind, item["page"], e.detail), blocking=True, confirmable=True,
                why_not_confirmable=None, drop_options=[], mrn=None, severity="error")
    return item


def _dropped(tid: str, times: dict) -> dict:
    t = times[tid]
    return {"treatment_id": tid, "mrn": t.mrn, "service_date": t.service_date.isoformat()}


def by_patient(patients, lines: list, review_items: list) -> list:
    """Story S1.5: the month view's rows. One entry per patient with billed lines or items to review,
    ordered by MRN: {mrn, name, lines (code, service_date, units, ...), review_count}. Review items
    with no MRN (month-level exceptions) are not counted against any patient."""
    names = {p.mrn: p.display_name for p in patients}
    mrns = sorted({ln["mrn"] for ln in lines} | {i["mrn"] for i in review_items if i.get("mrn")})
    return [{"mrn": mrn,
             "name": names.get(mrn) or "",
             "lines": [ln for ln in lines if ln["mrn"] == mrn],
             "review_count": sum(1 for i in review_items if i.get("mrn") == mrn)}
            for mrn in mrns]


def _split_times(lines: list) -> None:
    """Same code, same day, billed n times (the repeats carry modifier 76): the engine links every line to
    all n treatments, so each line would show all n times. When a group of n lines shares exactly n times,
    give line i the i-th time, so every row on screen reads differently (round 2 finding)."""
    groups = {}
    for ln in lines:
        groups.setdefault((ln["mrn"], ln["code"], ln["service_date"]), []).append(ln)
    for group in groups.values():
        shared = group[0]["times"]
        if len(group) > 1 and len(shared) == len(group) and all(g["times"] == shared for g in group):
            for i, g in enumerate(group):
                g["times"] = [shared[i]]


def _line(ln, times=None) -> dict:
    """One billed line. `times` maps treatment_id -> Treatment; the line lists the HHMM row labels (times given)
    and, for timed codes, the minutes recorded,
    so the month view can tell apart two lines with the same code and date (round 2 finding)."""
    times = times or {}
    treated = [times[t] for t in ln.treatment_ids if t in times]
    given = sorted({t.source_ref.row_label for t in treated if re.fullmatch(r"\d{4}", t.source_ref.row_label or "")})
    minutes = sum(t.quantity.value for t in treated if t.quantity.kind == "minutes") or None
    return {"mrn": ln.mrn, "code": ln.code, "service_date": ln.service_date.isoformat(), "units": ln.units,
            "modifiers": list(ln.modifiers), "icd10": list(ln.icd10), "treatment_ids": list(ln.treatment_ids),
            "times": given, "minutes": minutes}


def _finding(f) -> dict:
    return {"rule_id": f.rule_id, "severity": f.severity, "message": f.message, "mrn": f.mrn, "code": f.code,
            "service_date": f.service_date.isoformat() if f.service_date else None, "refs": list(f.refs)}


def _exception(e) -> dict:
    ref = e.source_ref
    return {"kind": e.kind, "detail": e.detail, "page": getattr(ref, "page", None) if ref else None}
