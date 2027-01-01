#!/usr/bin/env python3
"""
Portable Playwright + Pillow environment check for AgentBridge Visual Verify & browser smoke tests.
Outputs a JSON summary and exits 0 when headless Chromium is ready.
"""
import json
import sys


def main() -> int:
    report = {
        "python": sys.executable,
        "pythonVersion": sys.version.split()[0],
        "playwright": False,
        "pillow": False,
        "chromiumReady": False,
        "installHint": "pip install playwright pillow && python -m playwright install chromium",
    }

    try:
        from playwright.sync_api import sync_playwright

        report["playwright"] = True
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            browser.close()
        report["chromiumReady"] = True
    except Exception as exc:
        report["playwrightError"] = str(exc)[:300]

    try:
        import PIL  # noqa: F401

        report["pillow"] = True
    except Exception as exc:
        report["pillowError"] = str(exc)[:200]

    print(json.dumps(report, ensure_ascii=False))
    return 0 if report["playwright"] and report["chromiumReady"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
