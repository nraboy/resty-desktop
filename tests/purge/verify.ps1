# Windows check for "Purge Excluded Files": does a drive-letter exclude, translated to the
# snapshot form (C:\a\b -> /C/a/b, as purge.rs does), match inside `restic rewrite`?
# Uses a throwaway repository under %TEMP%. Run:  powershell -File tests\purge\verify.ps1
$ErrorActionPreference = "Stop"
if (-not (Get-Command restic -ErrorAction SilentlyContinue)) { Write-Host "restic not found; skipping"; exit 0 }

$work = Join-Path $env:TEMP ("resty-purge-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force "$work\src\cache", "$work\src\keep" | Out-Null
Set-Content "$work\src\cache\c.bin" "c"
Set-Content "$work\src\keep\main" "m"
$env:RESTIC_REPOSITORY = "$work\repo"; $env:RESTIC_PASSWORD = "x"; $env:RESTIC_CACHE_DIR = "$work\rcache"
Remove-Item Env:RESTIC_HOST -ErrorAction SilentlyContinue

try {
  restic version
  restic init | Out-Null
  restic backup "$work\src" | Out-Null
  $native = "$work\src\cache"
  $tree = "/" + $native.Substring(0, 1).ToUpper() + $native.Substring(2).Replace("\", "/")
  foreach ($pattern in @($native, $tree, "cache")) {
    $out = restic rewrite --forget -vv --dry-run --exclude $pattern latest
    $hit = [bool]($out | Select-String -Pattern "^excluding .*cache")
    Write-Host ("{0,-6} {1}" -f $(if ($hit) { "MATCH" } else { "none" }), $pattern)
  }
  $lower = $work.Substring(0, 1).ToLower() + $work.Substring(1)
  restic backup "$lower\src" --tag lower | Out-Null
  Write-Host "Tree paths of a backup whose source was typed with a lowercase drive:"
  restic ls latest --tag lower | Select-Object -First 3
  $upperTree = "/" + $lower.Substring(0, 1).ToUpper() + $lower.Substring(2).Replace("\", "/") + "/src/cache"
  $out = restic rewrite --forget -vv --dry-run --exclude $upperTree --tag lower
  Write-Host ("{0,-6} {1}" -f $(if ($out | Select-String -Pattern "^excluding .*cache") { "MATCH" } else { "none" }), $upperTree)
  Write-Host "Expected: the translated /C/... form and 'cache' match; the C:\ form likely does not."
  Write-Host "Snapshot paths:"; restic ls latest
} finally {
  Remove-Item -Recurse -Force $work
}
