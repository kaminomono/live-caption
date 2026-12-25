# -*- coding: utf-8 -*-
# v2.0.0 改名的設定:程式裡不能再用舊名稱
import os, re
from lib import SRC, eq, ok

OLD = r"\b(sum(?:Ai|Model|Url|File|Separate|ApiModel|Boost|BoostCtx)|llamaPrompt|llamaContext|llamaFallback|llamaStepMmproj)\b"


def test_old_names():
    """舊的設定名稱只能出現在 defaults.js 的轉換表"""
    left, n = [], 0
    for d in (SRC, os.path.join(SRC, "bg")):
        for f in sorted(os.listdir(d)):
            if not f.endswith((".js", ".html")): continue
            s = open(os.path.join(d, f), encoding="utf-8").read(); n += 1
            if f == "defaults.js":
                s, k = re.subn(r"const LC_RENAMED = \{.*?\};", "", s, flags=re.S); eq(k, 1, "defaults.js 的轉換表")
            left += [f"{f}:{s[:m.start()].count(chr(10)) + 1} {m.group(1)}" for m in re.finditer(OLD, s)]
    ok(n > 20, "沒有掃到程式檔"); eq(left, [], "殘留的舊名稱")
