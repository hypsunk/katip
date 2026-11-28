param(
  [string]$Source = $env:KATIP_SOURCE_DIR,
  [string]$Prefix = $env:KATIP_INSTALL_PREFIX
)

$ErrorActionPreference = "Stop"

$node = (Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$npmCommand = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue
if (-not $npmCommand) {
  $npmCommand = Get-Command npm -CommandType Application -ErrorAction Stop
}
$npm = ($npmCommand | Select-Object -First 1).Source

if (-not $Source) {
  $scriptRoot = if ($PSScriptRoot) { [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\..")) } else { $null }
  $Source = if ($scriptRoot -and (Test-Path -LiteralPath (Join-Path $scriptRoot "package.json") -PathType Leaf)) { $scriptRoot } else { (Get-Location).Path }
}
$sourceRoot = (Resolve-Path -LiteralPath $Source).Path
$manifestPath = Join-Path $sourceRoot "package.json"
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
  throw "Kaynak deposunu -Source ile belirtin; package.json bulunamadı. Depo: https://github.com/hypsunk/katip"
}
$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($manifest.name -ne "@hypsunk/katip" -or $manifest.bin.katip -ne "bin/katip.js") {
  throw "Kaynak, @hypsunk/katip paketi ve katip çalıştırıcısı içermelidir."
}
& $node (Join-Path $sourceRoot "scripts\check-node-version.mjs")
if ($LASTEXITCODE -ne 0) { throw "Desteklenen Node.js sürümünü kurun: https://nodejs.org" }

if ($Prefix) {
  New-Item -ItemType Directory -Path $Prefix -Force | Out-Null
  $Prefix = (Resolve-Path -LiteralPath $Prefix).Path
}
$previousPrefix = $env:npm_config_prefix
Push-Location -LiteralPath $sourceRoot
try {
  Write-Host "==> KATIP bağımlılıkları kuruluyor: $sourceRoot"
  & $npm install --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { throw "npm install başarısız oldu ($LASTEXITCODE)." }
  Write-Host "==> KATIP derleniyor"
  & $npm run build
  if ($LASTEXITCODE -ne 0) { throw "npm run build başarısız oldu ($LASTEXITCODE)." }
  Write-Host "==> katip komutu yerel kaynak deposuna bağlanıyor"
  if ($Prefix) { $env:npm_config_prefix = $Prefix }
  & $npm link --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { throw "npm link başarısız oldu ($LASTEXITCODE). Yazılabilir bir -Prefix dizini seçin." }
  $resolvedPrefix = (& $npm prefix -g | Out-String).Trim()
  if ($LASTEXITCODE -ne 0) { throw "npm global bağlantı dizini belirlenemedi ($LASTEXITCODE)." }
} finally {
  if ($null -eq $previousPrefix) {
    Remove-Item Env:npm_config_prefix -ErrorAction SilentlyContinue
  } else {
    $env:npm_config_prefix = $previousPrefix
  }
  Pop-Location
}

$binDir = if ($env:OS -eq "Windows_NT") { $resolvedPrefix } else { Join-Path $resolvedPrefix "bin" }
Write-Host ""
Write-Host "KATIP yerel kaynaktan kuruldu. Kaynak dizinini silmeyin veya taşımayın."
Write-Host "npm bağlantı dizini: $binDir"
Write-Host "Bu dizin PATH içinde değilse kullanıcı PATH ayarına ekleyip yeni bir terminal açın."
Write-Host "Başlangıç: katip kurulum"
Write-Host "Yardım: katip yardim"
