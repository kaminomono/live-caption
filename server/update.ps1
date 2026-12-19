# 直播即時字幕:更新到 GitHub 上「最新 Release」的版本(由根目錄的 更新.bat 呼叫)
#   v1.19.0 起只更新到已發布的 Release;推到 main 但還沒發布的修改不會被下載
#   - 資料夾是用 git clone 下載的:抓取 tag 後快轉到最新 Release
#   - 其他(下載 ZIP 解壓縮的):下載最新 Release 的 ZIP 覆蓋程式檔,保留 server_config.json 與執行時產生的檔案
# 更新.bat 會先把本檔複製到暫存資料夾再執行,避免覆蓋到執行中的腳本
param(
  [Parameter(Mandatory = $true)][string]$Root
)
$ErrorActionPreference = 'Stop'
# 關閉下載 / 解壓縮的進度列:進度列重繪時算錯中文字寬度,會在畫面上留下疊字;關閉後下載也比較快
$ProgressPreference = 'SilentlyContinue'
$Repo = 'kaminomono/live-caption'
# ZIP 模式不覆蓋的檔案(使用者自己的設定與執行時產生的資料;多數不在 GitHub 上,列出來保險)
$Keep = @('server_config.json', 'suggest.json', 'server.log', 'server.prev.log', 'llama.pid', 'llama.log', 'llama.log.prev', 'llama_get.json', 'llama2.pid', 'llama2.log', 'llama2.log.prev', 'llama3.pid', 'llama3.log', 'llama3.log.prev', 'com.livecaption.server.json')

function Get-Ver($dir) {
  try { (Get-Content -Raw -Encoding UTF8 (Join-Path $dir 'manifest.json') | ConvertFrom-Json).version } catch { '?' }
}
# 安裝項目的指紋:安裝服務啟動器.bat 與 server\setup_*.py 任何一個有變動,就提醒重跑安裝
function Get-SetupHash($dir) {
  $files = @(Get-Item (Join-Path $dir 'server\安裝服務啟動器.bat') -ErrorAction SilentlyContinue) +
           @(Get-ChildItem (Join-Path $dir 'server') -Filter 'setup_*.py' -ErrorAction SilentlyContinue | Sort-Object Name)
  ($files | ForEach-Object { $_.Name + ':' + (Get-FileHash $_.FullName -Algorithm SHA256).Hash }) -join '|'
}
# 最新 Release 的 tag:先用 GitHub API,失敗時改看 releases/latest 轉址到哪個 tag
function Get-LatestTag {
  try {
    $r = Invoke-RestMethod -UseBasicParsing -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers @{ 'User-Agent' = 'live-caption-update' }
    if ($r.tag_name) { return [string]$r.tag_name }
  } catch {}
  $req = [Net.WebRequest]::Create("https://github.com/$Repo/releases/latest")
  $req.AllowAutoRedirect = $false
  $req.UserAgent = 'live-caption-update'
  $resp = $req.GetResponse()
  try { $loc = $resp.Headers['Location'] } finally { $resp.Close() }
  if ($loc -match '/releases/tag/([^/?#]+)') { return [Uri]::UnescapeDataString($Matches[1]) }
  throw '找不到最新的 Release'
}
function Done($code) {
  Write-Host ''
  Read-Host '按 Enter 關閉視窗' | Out-Null
  exit $code
}

$Root = (Resolve-Path $Root).Path
if (-not (Test-Path (Join-Path $Root 'manifest.json'))) {
  Write-Host "找不到 manifest.json,請把 更新.bat 放在擴充功能資料夾裡執行:$Root" -ForegroundColor Red
  Done 1
}
Write-Host '直播即時字幕 - 更新' -ForegroundColor Cyan
Write-Host "資料夾:$Root"
$old = Get-Ver $Root
$setupOld = Get-SetupHash $Root
Write-Host "目前版本:v$old"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
try {
  $tag = Get-LatestTag
} catch {
  Write-Host ('查詢最新版本失敗:' + $_.Exception.Message) -ForegroundColor Red
  Write-Host "請確認網路能連線 GitHub,或手動到 https://github.com/$Repo/releases 下載。"
  Done 1
}
Write-Host "最新發布版本:$tag"
Write-Host ''

$git = Get-Command git -ErrorAction SilentlyContinue
if ($git -and (Test-Path (Join-Path $Root '.git'))) {
  # ---------- git 模式 ----------
  Write-Host "偵測到 git 下載的資料夾,抓取最新版本並快轉到 $tag…"
  & git -C $Root fetch --tags --force origin
  if ($LASTEXITCODE -eq 0) { & git -C $Root merge --ff-only "refs/tags/$tag" }
  if ($LASTEXITCODE -ne 0) {
    Write-Host ''
    Write-Host 'git 更新失敗。常見原因:你改過的檔案與新版本衝突,或網路無法連線 GitHub。' -ForegroundColor Red
    Write-Host '可在資料夾執行 git status 查看;不需要保留自己的修改時,可改用 git stash 後再更新一次。'
    Done 1
  }
} else {
  # ---------- ZIP 模式 ----------
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('live-caption-update-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    $zip = Join-Path $tmp 'src.zip'
    Write-Host "從 GitHub 下載 $tag($Repo)…"
    Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/$Repo/archive/refs/tags/$([Uri]::EscapeDataString($tag)).zip" -OutFile $zip
    Write-Host '解壓縮…'
    Expand-Archive -Path $zip -DestinationPath $tmp -Force
    $src = Get-ChildItem $tmp -Directory | Select-Object -First 1
    if (-not $src -or -not (Test-Path (Join-Path $src.FullName 'manifest.json'))) { throw '下載的檔案內容不正確(找不到 manifest.json)' }
    $new = Get-Ver $src.FullName
    Write-Host "最新版本:v$new"
    Write-Host '覆蓋程式檔(保留 server_config.json 等個人設定)…'
    # robocopy:/E 含子資料夾、/XF 排除檔案;結束碼 0~7 代表成功
    $rcArgs = @($src.FullName, $Root, '/E', '/R:2', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/XF') + $Keep
    & robocopy @rcArgs | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "複製檔案失敗(robocopy 結束碼 $LASTEXITCODE);請確認沒有程式正在開啟資料夾裡的檔案" }
  } catch {
    Write-Host ''
    Write-Host ('更新失敗:' + $_.Exception.Message) -ForegroundColor Red
    Write-Host "也可以手動到 https://github.com/$Repo/releases 下載 ZIP 覆蓋。"
    Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
    Done 1
  }
  Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

$new = Get-Ver $Root
Write-Host ''
if ($new -eq $old) {
  Write-Host "已經是最新版本(v$new)。" -ForegroundColor Green
} else {
  Write-Host "更新完成:v$old → v$new" -ForegroundColor Green
}

# 安裝需求變了(安裝服務啟動器.bat 或 setup_*.py 有變動):提醒重跑安裝程式
if ($setupOld -ne (Get-SetupHash $Root)) {
  Write-Host ''
  Write-Host '這次更新變更了執行環境的安裝項目,需要重新執行「server\安裝服務啟動器.bat」。' -ForegroundColor Yellow
  $a = Read-Host '現在執行嗎?(Y/N,預設 Y)'
  if ($a -eq '' -or $a -match '^[Yy]') {
    Start-Process -FilePath (Join-Path $Root 'server\安裝服務啟動器.bat') -WorkingDirectory (Join-Path $Root 'server')
  }
}

if ($new -ne $old) {
  Write-Host ''
  Write-Host '最後一步:讓瀏覽器載入新版本(擇一)' -ForegroundColor Cyan
  Write-Host '  ‧ 工具列選單按「重新載入擴充功能」'
  Write-Host '  ‧ 或到 chrome://extensions 在本擴充功能卡片上按 ↻'
  Write-Host '  之後重新整理已開啟的直播分頁。字幕服務會自動改用新版本(不用重新安裝)。'
}
Done 0
