#!/usr/bin/env python3
"""
Production bundle browser E2E smoke test for AgentBridge.
Boots compiled `dist/server/index.js` with an isolated temp data directory and
verifies via headless Chromium (Playwright):
  1. First-paint `/` loads only core chunks with zero modal prefetch
  2. Clicking '新建' dynamically loads `SessionModal-*.js`
  3. `/mobile` dynamically loads `MobileConsoleView-*.js`
  4. Zero console errors and zero uncaught page errors
"""
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright

REPO_ROOT = Path(__file__).resolve().parent.parent
DIST_ENTRY = REPO_ROOT / "dist" / "server" / "index.js"


def pick_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def main() -> int:
    if not DIST_ENTRY.exists():
        print(f"ERROR: Missing compiled server bundle: {DIST_ENTRY}. Run `npm run build` first.", file=sys.stderr)
        return 1

    port = pick_free_port()
    tmp_data = tempfile.mkdtemp(prefix="agentbridge-browser-smoke-")
    env = os.environ.copy()
    env["PORT"] = str(port)
    env["AGENT_BRIDGE_DATA_DIR"] = tmp_data
    env["GEMINI_WEB_MCP_ENABLED"] = "false"

    proc = subprocess.Popen(
        ["node", str(DIST_ENTRY)],
        cwd=str(REPO_ROOT),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )

    base = f"http://127.0.0.1:{port}"
    try:
        ready = False
        for _ in range(40):
            try:
                with urllib.request.urlopen(f"{base}/api/state", timeout=5) as r:
                    if r.status == 200:
                        ready = True
                        break
            except Exception:
                time.sleep(0.25)
        if not ready:
            print("ERROR: Production server failed to become ready within 10s", file=sys.stderr)
            return 1

        console_errors: list[str] = []
        page_errors: list[str] = []
        js_chunks: list[str] = []

        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            page = browser.new_page(viewport={"width": 1440, "height": 900})
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: page_errors.append(str(e)))
            page.on(
                "response",
                lambda r: js_chunks.append(r.url.split("/")[-1])
                if "/assets/" in r.url and r.url.endswith(".js")
                else None,
            )

            # 1. Desktop `/` first paint
            page.goto(f"{base}/", wait_until="networkidle", timeout=20000)
            initial_chunks = sorted(set(js_chunks))
            prefetched_modals = [
                c
                for c in initial_chunks
                if any(k in c for k in ("SessionModal", "SettingsModal", "HtmlPreviewModal", "DeliveryModal"))
            ]
            assert not prefetched_modals, f"Unexpected modal prefetch on first paint: {prefetched_modals}"

            # 2. On-demand modal lazy load
            new_btn = page.locator("button", has_text="新建").first
            assert new_btn.count() > 0, "Missing '新建' button on desktop view"
            new_btn.click()
            page.wait_for_timeout(400)
            after_modal_chunks = sorted(set(js_chunks) - set(initial_chunks))
            assert any("SessionModal" in c for c in after_modal_chunks), (
                f"Expected SessionModal chunk on click, got: {after_modal_chunks}"
            )

            # 3. Mobile `/mobile` route — Empty-session state assertions (390x844)
            page.set_viewport_size({"width": 390, "height": 844})
            page.goto(f"{base}/mobile", wait_until="networkidle", timeout=20000)
            mobile_chunks = [c for c in sorted(set(js_chunks)) if "MobileConsoleView" in c]
            assert mobile_chunks, "Expected MobileConsoleView chunk on /mobile"

            mobile_shell_selectors = [
                '[data-testid="mobile-console"]',
                '[data-testid="mobile-header"]',
                '[data-testid="mobile-sse-dot"]',
                '[data-testid="mobile-theme-toggle"]',
                '[data-testid="mobile-switch-desktop"]',
                '[data-testid="mobile-tablist"]',
                '[data-testid="mobile-tab-writes"]',
                '[data-testid="mobile-tab-deliveries"]',
                '[data-testid="mobile-tab-digests"]',
                '[data-testid="mobile-main"]',
            ]
            for sel in mobile_shell_selectors:
                page.locator(sel).first.wait_for(state="visible", timeout=5000)

            # Empty state across all 3 mobile tabs
            page.locator('[data-testid="mobile-writes-empty"]').first.wait_for(state="visible", timeout=5000)
            page.locator('[data-testid="mobile-tab-deliveries"]').click()
            page.locator('[data-testid="mobile-deliveries-refresh"]').first.wait_for(state="visible", timeout=5000)
            page.locator('[data-testid="mobile-deliveries-empty"]').first.wait_for(state="visible", timeout=5000)
            page.locator('[data-testid="mobile-tab-digests"]').click()
            page.locator('[data-testid="mobile-digests-empty"]').first.wait_for(state="visible", timeout=5000)

            empty_overflow = int(
                page.evaluate("() => Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth))")
            )
            assert empty_overflow <= 4, f"Mobile empty-state horizontal overflow: {empty_overflow}px"

            # 4. Mobile `/mobile` route — Populated-session state (session + pending write + digest)
            import json as _json

            def _api_post(path_str: str, payload: dict) -> dict:
                req = urllib.request.Request(
                    f"{base}{path_str}",
                    data=_json.dumps(payload).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                try:
                    with urllib.request.urlopen(req, timeout=10) as resp:
                        return _json.loads(resp.read().decode("utf-8"))
                except urllib.error.HTTPError as he:
                    body = he.read().decode("utf-8", errors="replace")
                    raise RuntimeError(f"POST {path_str} failed ({he.code}): {body}") from he

            sess = _api_post(
                "/api/sessions",
                {
                    "title": "Mobile Smoke Session",
                    "goal": "Verify mobile populated DOM",
                    "workspaceDir": tmp_data,
                    "participants": ["gemini", "codex"],
                    "debatePreset": "dev_pipeline",
                },
            )
            _api_post(
                "/api/writes/propose",
                {
                    "targetPath": str(Path(tmp_data) / "mobile-smoke.txt"),
                    "content": "hello mobile console\n",
                    "kind": "overwrite",
                    "requestedBy": "codex",
                    "sessionId": sess["id"],
                },
            )
            _api_post(f"/api/sessions/{sess['id']}/digest", {})

            page.goto(f"{base}/mobile", wait_until="networkidle", timeout=20000)
            for sel in [
                '[data-testid="mobile-write-card"]',
                '[data-testid="mobile-write-approve"]',
                '[data-testid="mobile-write-reject"]',
            ]:
                page.locator(sel).first.wait_for(state="visible", timeout=5000)

            page.locator('[data-testid="mobile-tab-digests"]').click()
            page.locator('[data-testid="mobile-digest-card"]').first.wait_for(state="visible", timeout=5000)

            # 5. Mobile `/mobile` route — Populated Deliveries tab (real isolated Git Worktree)
            git_repo = Path(tmp_data) / "smoke-repo"
            git_repo.mkdir(parents=True, exist_ok=True)
            subprocess.run(["git", "init", "-b", "main"], cwd=str(git_repo), check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            subprocess.run(["git", "config", "user.email", "smoke@agentbridge.local"], cwd=str(git_repo), check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            subprocess.run(["git", "config", "user.name", "Smoke"], cwd=str(git_repo), check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            (git_repo / "README.md").write_text("# smoke\n", encoding="utf-8")
            subprocess.run(["git", "add", "README.md"], cwd=str(git_repo), check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            subprocess.run(["git", "commit", "-m", "init"], cwd=str(git_repo), check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

            # Authorize the isolated temp git_repo inside this ephemeral smoke server instance
            patch_req = urllib.request.Request(
                f"{base}/api/config",
                data=_json.dumps({"writePolicy": {"defaultWorkspace": str(git_repo), "allowedDirs": [str(git_repo)]}}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="PATCH",
            )
            with urllib.request.urlopen(patch_req, timeout=10) as resp:
                resp.read()

            wt_sess = _api_post(
                "/api/sessions",
                {
                    "title": "Mobile Delivery Smoke",
                    "goal": "Verify mobile delivery approval queue",
                    "workspaceDir": str(git_repo),
                    "isolationMode": "git_worktree",
                    "participants": ["gemini", "codex"],
                    "debatePreset": "dev_pipeline",
                },
            )
            page.locator('[data-testid="mobile-tab-deliveries"]').click()
            page.locator('[data-testid="mobile-deliveries-refresh"]').click()
            for sel in [
                '[data-testid="mobile-delivery-card"]',
                '[data-testid="mobile-delivery-risk"]',
                '[data-testid="mobile-delivery-merge"]',
                '[data-testid="mobile-delivery-keep"]',
                '[data-testid="mobile-delivery-discard"]',
            ]:
                page.locator(sel).first.wait_for(state="visible", timeout=8000)

            populated_overflow = int(
                page.evaluate("() => Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth))")
            )
            assert populated_overflow <= 4, f"Mobile populated-state horizontal overflow: {populated_overflow}px"
            # Cleanup isolated worktree before deleting temp dir
            req_del = urllib.request.Request(
                f"{base}/api/sessions/{wt_sess['id']}/worktree?deleteBranch=true&status=abandoned",
                method="DELETE",
            )
            try:
                urllib.request.urlopen(req_del, timeout=10).close()
            except Exception:
                pass

            browser.close()

        assert not console_errors, f"Browser console errors: {console_errors}"
        assert not page_errors, f"Uncaught page errors: {page_errors}"

        print(
            f"BROWSER_SMOKE_PASS port={port} initial_chunks={len(initial_chunks)} "
            f"modal_chunk={after_modal_chunks[0]} mobile_chunk={mobile_chunks[0]} "
            f"mobile_empty_overflow={empty_overflow}px mobile_populated_overflow={populated_overflow}px"
        )
        return 0
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except Exception:
            proc.kill()
        shutil.rmtree(tmp_data, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
