#!/usr/bin/env python3
"""
Headless Playwright Visual Verify runner for AgentBridge VerificationGate.
Captures a full-page screenshot, collects console/page errors, verifies required
DOM selectors are visible, and measures horizontal layout overflow.
"""
import argparse
import json
import sys
from pathlib import Path


def main() -> int:
    parser = argparse.ArgumentParser(description="AgentBridge Visual Verify Gate Runner")
    parser.add_argument("--url", required=True)
    parser.add_argument("--width", type=int, default=1440)
    parser.add_argument("--height", type=int, default=900)
    parser.add_argument("--out", required=True)
    parser.add_argument("--selectors-json", default="[]")
    parser.add_argument("--wait-ms", type=int, default=300)
    parser.add_argument("--timeout-ms", type=int, default=20000)
    args = parser.parse_args()

    try:
        from playwright.sync_api import sync_playwright
    except Exception as exc:
        print(json.dumps({"error": f"Playwright Python is not available: {exc}"}))
        return 2

    try:
        selectors = json.loads(args.selectors_json or "[]")
        if not isinstance(selectors, list):
            selectors = []
    except Exception:
        selectors = []

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)

    console_errors: list[str] = []
    page_errors: list[str] = []
    missing_selectors: list[str] = []
    overflow_px = 0
    page_title = ""

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            page = browser.new_page(viewport={"width": args.width, "height": args.height})
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: page_errors.append(str(e)))

            page.goto(args.url, wait_until="load", timeout=args.timeout_ms)
            if args.wait_ms > 0:
                page.wait_for_timeout(args.wait_ms)

            page_title = page.title() or ""

            for sel in selectors:
                sel_str = str(sel).strip()
                if not sel_str:
                    continue
                try:
                    loc = page.locator(sel_str)
                    loc.first.wait_for(state="visible", timeout=min(3000, args.timeout_ms))
                    if loc.count() == 0 or not loc.first.is_visible():
                        missing_selectors.append(sel_str)
                except Exception:
                    missing_selectors.append(sel_str)

            try:
                overflow_px = int(
                    page.evaluate(
                        "() => Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth))"
                    )
                )
            except Exception:
                overflow_px = 0

            page.screenshot(path=str(out_path), full_page=True)
            browser.close()
    except Exception as exc:
        print(json.dumps({"error": f"Visual verify execution failed: {exc}"}))
        return 1

    payload = {
        "screenshotPath": str(out_path),
        "consoleErrors": console_errors[:30],
        "pageErrors": page_errors[:30],
        "missingSelectors": missing_selectors[:30],
        "horizontalOverflowPx": max(0, overflow_px),
        "title": page_title[:200],
    }
    print(json.dumps(payload, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
