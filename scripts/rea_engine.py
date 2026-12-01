"""Small receipt and feature-parity checks for the Loam Electron rebuild."""
from __future__ import annotations

import hashlib
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RECEIPTS = ROOT / "receipts.json"
IGNORE_PARTS = {"node_modules", ".git", "dist", "release", "__pycache__"}
SOURCE_SUFFIXES = {".cjs", ".js", ".html", ".css", ".json", ".md", ".py"}


def source_files() -> list[Path]:
    files = []
    for item in ROOT.rglob("*"):
        if not item.is_file() or item == RECEIPTS or item.suffix.lower() not in SOURCE_SUFFIXES:
            continue
        if any(part in IGNORE_PARTS for part in item.relative_to(ROOT).parts):
            continue
        files.append(item)
    return sorted(files)


def file_receipt(item: Path) -> dict[str, object]:
    content = item.read_bytes()
    return {
        "path": item.relative_to(ROOT).as_posix(),
        "size_bytes": len(content),
        "sha256": hashlib.sha256(content).hexdigest(),
    }


def refresh_receipts() -> int:
    manifest = {"schema_version": 1, "files": [file_receipt(item) for item in source_files()]}
    RECEIPTS.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"REFRESHED {len(manifest['files'])} file receipts")
    return 0


def verify_receipts() -> int:
    if not RECEIPTS.is_file():
        print("FAIL receipts.json is missing; run refresh-receipts after the final edit")
        return 1
    manifest = json.loads(RECEIPTS.read_text(encoding="utf-8"))
    recorded = {entry["path"]: entry for entry in manifest.get("files", [])}
    current = {item.relative_to(ROOT).as_posix(): item for item in source_files()}
    errors = []
    for relative, item in current.items():
        record = recorded.get(relative)
        if record is None:
            errors.append(f"unreceipted file: {relative}")
            continue
        actual = file_receipt(item)
        if actual["size_bytes"] <= 0:
            errors.append(f"empty file: {relative}")
        if actual != record:
            errors.append(f"receipt mismatch: {relative}")
    for stale in sorted(set(recorded) - set(current)):
        errors.append(f"stale receipt: {stale}")
    if errors:
        for error in errors:
            print(f"FAIL {error}")
        return 1
    print(f"PASS {len(current)} files; all sizes > 0 and SHA-256 receipts match")
    return 0


def audit_parity() -> int:
    spec = ROOT / "SPEC.md"
    if not spec.is_file():
        print("FAIL SPEC.md is missing")
        return 1
    text = spec.read_text(encoding="utf-8")
    feature_rows = re.findall(r"\|\s*(FEAT-\d{3})\s*\|[^\n]*?\|\s*(TEST-\d{3})\s*\|", text)
    if not feature_rows:
        print("FAIL SPEC.md contains no feature-to-test rows")
        return 1
    test_sources = list((ROOT / "tests").glob("*.test.cjs")) + [ROOT / "scripts" / "self-check.cjs"]
    test_text = "\n".join(item.read_text(encoding="utf-8") for item in test_sources if item.is_file())
    test_ids = set(re.findall(r"TEST-\d{3}", test_text))
    required_ids = {test_id for _, test_id in feature_rows}
    extra_ids = test_ids - required_ids
    missing_ids = required_ids - test_ids
    features = [feature_id for feature_id, _ in feature_rows]
    duplicate_features = sorted({feature_id for feature_id in features if features.count(feature_id) > 1})
    errors = []
    if missing_ids:
        errors.append(f"missing test IDs: {', '.join(sorted(missing_ids))}")
    if extra_ids:
        errors.append(f"tests without a SPEC row: {', '.join(sorted(extra_ids))}")
    if duplicate_features:
        errors.append(f"duplicate feature IDs: {', '.join(duplicate_features)}")
    if errors:
        for error in errors:
            print(f"FAIL {error}")
        return 1
    print(f"PASS {len(feature_rows)} features map to {len(required_ids)} test IDs; no unscoped test IDs")
    return 0


def clean_room_audit() -> int:
    implementation_roots = [ROOT / "electron", ROOT / "src", ROOT / "tests"]
    files = [item for folder in implementation_roots for item in folder.rglob("*") if item.is_file() and item.suffix.lower() in {".cjs", ".js", ".html", ".css"}]
    files.append(ROOT / "package.json")
    brand_pattern = re.compile(r"opencode|open\s*code", re.IGNORECASE)
    hits = []
    for item in files:
        for line_number, line in enumerate(item.read_text(encoding="utf-8").splitlines(), start=1):
            if brand_pattern.search(line):
                hits.append(f"{item.relative_to(ROOT).as_posix()}:{line_number}: target-brand token")
    product = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    if brand_pattern.search(f"{product.get('name', '')} {product.get('productName', '')}"):
        hits.append("package identity contains target-brand token")
    if hits:
        for hit in hits:
            print(f"FAIL {hit}")
        return 1
    print(f"PASS {len(files)} implementation and package files contain no target-brand token")
    return 0


def main() -> int:
    actions = {"refresh-receipts": refresh_receipts, "verify-receipts": verify_receipts, "audit-parity": audit_parity, "clean-room-audit": clean_room_audit}
    if len(sys.argv) != 2 or sys.argv[1] not in actions:
        print("Usage: python scripts/rea_engine.py {refresh-receipts|verify-receipts|audit-parity|clean-room-audit}")
        return 2
    return actions[sys.argv[1]]()


if __name__ == "__main__":
    raise SystemExit(main())
