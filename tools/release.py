# -*- coding: utf-8 -*-
# 發布新版本(開發者用,由 tools\發布新版本.bat 呼叫):
#   依 manifest.json 的版本號建立 GitHub Release(tag vX.Y.Z),說明取自 changelog.json
#   使用者的「新版本提示」與 更新.bat 只看最新 Release,所以推到 main 之後要執行本程式才算發布
# 需要:git、GitHub CLI(gh,已登入)
# 用法:python tools\release.py [--yes]   --yes 不詢問直接發布
import json, os, subprocess, sys, tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPO = "kaminomono/live-caption"
LEVEL = {"important": "🔴 重要", "normal": "一般", "minor": "可略過"}
YES = "--yes" in sys.argv


def run(*cmd, check=True):
    r = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, encoding="utf-8")
    if check and r.returncode != 0:
        raise SystemExit(f"執行失敗:{' '.join(cmd)}\n{(r.stderr or r.stdout).strip()}")
    return r.stdout.strip()


def key(v):
    return tuple(int(x) for x in v.lstrip("v").split("."))


def ask(msg):
    if YES:
        return True
    return input(msg + " (Y/N) ").strip().lower() in ("y", "yes")


def notes_for(ver, prev, changelog):
    rows = [v for v in changelog["versions"]
            if key(v["version"]) <= key(ver) and (prev is None or key(v["version"]) > key(prev))]
    out = []
    for v in rows:
        out.append(f"### v{v['version']}({LEVEL.get(v.get('level'), v.get('level', ''))},{v.get('date', '')})")
        out += [f"- {i}" for i in v.get("items", [])]
        out.append("")
    out += ["---",
            "**安裝**:下載下方的 Source code (zip) 解壓縮,執行 `server\\安裝服務啟動器.bat`,再到 `chrome://extensions` 載入資料夾。",
            "**更新**:已安裝的話執行資料夾裡的 `更新.bat`(v1.13.0 以上),完成後重新載入擴充功能。",
            "詳細說明見 README 與說明書.txt。"]
    return "\n".join(out)


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    ver = json.load(open(os.path.join(ROOT, "manifest.json"), encoding="utf-8"))["version"]
    tag = "v" + ver
    print(f"準備發布 {tag}")

    # 1. 檔案都已提交
    if run("git", "status", "--porcelain"):
        raise SystemExit("還有沒提交的修改:請先 commit 再發布(git status 查看)")

    # 2. 版本號沒有發布過
    run("git", "fetch", "--tags", "origin")
    if run("git", "tag", "--list", tag):
        raise SystemExit(f"{tag} 已經發布過了:請先調高 manifest.json 的版本號")

    # 3. changelog.json 最上面一筆就是這個版本
    changelog = json.load(open(os.path.join(ROOT, "changelog.json"), encoding="utf-8"))
    top = (changelog.get("versions") or [{}])[0].get("version")
    if top != ver:
        raise SystemExit(f"changelog.json 最上面一筆是 {top},不是 {ver}:請先補上這一版的更新內容")

    # 4. 已推送到 GitHub
    branch = run("git", "rev-parse", "--abbrev-ref", "HEAD")
    head = run("git", "rev-parse", "HEAD")
    remote = run("git", "rev-parse", f"origin/{branch}", check=False)
    if remote != head:
        if not ask(f"目前的 commit 還沒推送到 GitHub,現在推送 {branch}?"):
            raise SystemExit("已取消")
        run("git", "push", "origin", branch)

    # 5. 說明:列出上一個 Release 之後每一版的內容
    prev = run("gh", "release", "view", "-R", REPO, "--json", "tagName", "-q", ".tagName", check=False) or None
    if prev and key(prev) >= key(ver):
        raise SystemExit(f"最新的 Release 是 {prev},不比 {tag} 舊:請調高版本號")
    notes = notes_for(ver, prev.lstrip("v") if prev else None, changelog)
    print(f"\n上一個 Release:{prev or '(無)'}\n----- 發布說明 -----\n{notes}\n--------------------")
    if not ask(f"發布 {tag}?"):
        raise SystemExit("已取消")

    with tempfile.NamedTemporaryFile("w", suffix=".md", delete=False, encoding="utf-8") as f:
        f.write(notes)
    try:
        url = run("gh", "release", "create", tag, "-R", REPO, "--target", head, "--title", tag,
                  "--notes-file", f.name, "--latest")
    finally:
        os.remove(f.name)
    run("git", "fetch", "--tags", "origin")
    print(f"\n已發布:{url}\n使用者會在 6 小時內收到新版本提示。")


if __name__ == "__main__":
    main()
