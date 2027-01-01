#!/usr/bin/env python3
"""
Headless Playwright Visual Verify runner for AgentBridge VerificationGate.
Captures a full-page screenshot, collects console/page errors, verifies required
DOM selectors are visible, measures horizontal layout overflow, and optionally
computes pixel diff ratio + highlighted diff PNG against a golden baseline.
"""
import argparse
import json
from pathlib import Path


def main() -> int:
    parser = argparse.ArgumentParser(description="AgentBridge Visual Verify Gate Runner")
    parser.add_argument("--url", required=True)
    parser.add_argument("--width", type=int, default=1440)
    parser.add_argument("--height", type=int, default=900)
    parser.add_argument("--out", required=True)
    parser.add_argument("--baseline", default="")
    parser.add_argument("--diff-out", default="")
    parser.add_argument("--selectors-json", default="[]")
    parser.add_argument("--masks-json", default="[]")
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

    try:
        mask_selectors = json.loads(args.masks_json or "[]")
        if not isinstance(mask_selectors, list):
            mask_selectors = []
    except Exception:
        mask_selectors = []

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

            mask_locators = [page.locator(str(m).strip()) for m in mask_selectors if str(m).strip()]
            if mask_locators:
                page.screenshot(path=str(out_path), full_page=True, mask=mask_locators)
            else:
                page.screenshot(path=str(out_path), full_page=True)
            browser.close()
    except Exception as exc:
        print(json.dumps({"error": f"Visual verify execution failed: {exc}"}))
        return 1

    diff_ratio = None
    diff_pixels = None
    diff_path_str = None
    baseline_arg = (args.baseline or "").strip()
    diff_out_arg = (args.diff_out or "").strip()
    if baseline_arg and Path(baseline_arg).exists():
        try:
            from PIL import Image, ImageChops

            base_img = Image.open(baseline_arg).convert("RGBA")
            curr_img = Image.open(str(out_path)).convert("RGBA")
            w = max(base_img.width, curr_img.width)
            h = max(base_img.height, curr_img.height)
            if base_img.size != (w, h):
                canvas_b = Image.new("RGBA", (w, h), (0, 0, 0, 0))
                canvas_b.paste(base_img, (0, 0))
                base_img = canvas_b
            if curr_img.size != (w, h):
                canvas_c = Image.new("RGBA", (w, h), (0, 0, 0, 0))
                canvas_c.paste(curr_img, (0, 0))
                curr_img = canvas_c

            diff = ImageChops.difference(base_img, curr_img)
            raw = diff.tobytes()
            total_pixels = w * h
            changed = 0
            for i in range(0, len(raw), 4):
                if raw[i] > 12 or raw[i + 1] > 12 or raw[i + 2] > 12 or raw[i + 3] > 12:
                    changed += 1
            diff_pixels = changed
            diff_ratio = round(changed / total_pixels, 6) if total_pixels > 0 else 0.0

            if diff_out_arg and changed > 0:
                diff_out = Path(diff_out_arg)
                diff_out.parent.mkdir(parents=True, exist_ok=True)
                overlay = curr_img.convert("RGB")
                mask = diff.convert("L").point(lambda v: 255 if v > 12 else 0)
                red = Image.new("RGB", (w, h), (239, 68, 68))
                blended = Image.composite(red, overlay, mask)
                blended.save(str(diff_out))
                diff_path_str = str(diff_out)
        except Exception:
            diff_ratio = None
            diff_pixels = None
            diff_path_str = None

    payload = {
        "screenshotPath": str(out_path),
        "diffPath": diff_path_str,
        "diffRatio": diff_ratio,
        "diffPixels": diff_pixels,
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
