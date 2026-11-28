param(
  [string]$Source = $env:KATIP_SOURCE_DIR,
  [ValidateSet("Codex", "User", "Repo", "OpenCode")]
  [string]$Scope = "Codex",
  [string]$TargetDir = $env:KATIP_SKILLS_DIR
)

$ErrorActionPreference = "Stop"

function Assert-NoReparsePointAncestors {
  param([string]$Path)

  $current = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path)
  while ($current) {
    $item = $null
    try {
      $item = Get-Item -LiteralPath $current -Force -ErrorAction Stop
    } catch {
      if ($_.CategoryInfo.Category -ne [System.Management.Automation.ErrorCategory]::ObjectNotFound) {
        throw
      }
    }
    if ($item -and ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
      throw "Kaynak, kaynak dosyaları ve hedefin üst dizinleri bağlantı veya junction içeremez; fiziksel bir yol kullanın: $current"
    }
    $parent = Split-Path -Parent $current
    if (-not $parent -or $parent -eq $current) { break }
    $current = $parent
  }
}

if (-not $PSBoundParameters.ContainsKey("Scope") -and $env:KATIP_SKILLS_SCOPE) {
  $Scope = $env:KATIP_SKILLS_SCOPE
}
if (-not $Source) {
  $scriptRoot = if ($PSScriptRoot) { [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\..")) } else { $null }
  $Source = if ($scriptRoot -and (Test-Path -LiteralPath (Join-Path $scriptRoot "skills") -PathType Container) -and (Test-Path -LiteralPath (Join-Path $scriptRoot "prompts") -PathType Container)) { $scriptRoot } else { (Get-Location).Path }
}
$sourceRoot = (Resolve-Path -LiteralPath $Source).Path
Assert-NoReparsePointAncestors -Path $sourceRoot
foreach ($directory in @("skills", "prompts")) {
  Assert-NoReparsePointAncestors -Path (Join-Path $sourceRoot $directory)
  if (-not (Test-Path -LiteralPath (Join-Path $sourceRoot $directory) -PathType Container)) {
    throw "Kaynak dizininde $directory bulunamadı: $sourceRoot. Kaynak deposunu -Source ile belirtin."
  }
}
foreach ($file in @("AGENTS.md")) {
  Assert-NoReparsePointAncestors -Path (Join-Path $sourceRoot $file)
  if (-not (Test-Path -LiteralPath (Join-Path $sourceRoot $file) -PathType Leaf)) {
    throw "Kaynak dizininde $file bulunamadı: $sourceRoot"
  }
}

if (-not $TargetDir) {
  switch ($Scope) {
    "Repo" { $TargetDir = Join-Path (Get-Location).Path ".agents\skills\katip" }
    "OpenCode" { $TargetDir = Join-Path (Get-Location).Path ".opencode\skills\katip" }
    default {
      $codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $HOME ".codex" }
      $TargetDir = Join-Path $codexHome "skills\katip"
    }
  }
}
$installDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($TargetDir)
Assert-NoReparsePointAncestors -Path $installDir
$comparison = if ($env:OS -eq "Windows_NT") { [System.StringComparison]::OrdinalIgnoreCase } else { [System.StringComparison]::Ordinal }
$separator = [System.IO.Path]::DirectorySeparatorChar
$targetBoundary = $installDir.TrimEnd([char[]]"\/") + $separator
foreach ($directory in @("skills", "prompts")) {
  $resourceBoundary = (Join-Path $sourceRoot $directory).TrimEnd([char[]]"\/") + $separator
  if ($resourceBoundary.StartsWith($targetBoundary, $comparison) -or $targetBoundary.StartsWith($resourceBoundary, $comparison)) {
    throw "Hedef, kaynak beceri veya komut diziniyle çakışamaz."
  }
}

$installParent = Split-Path -Parent $installDir
New-Item -ItemType Directory -Path $installParent -Force | Out-Null
$tempDir = Join-Path $installParent (".katip-skills-" + [guid]::NewGuid().ToString("N"))
$nextDir = Join-Path $tempDir "next"
$previousDir = Join-Path $tempDir "previous"
$hadPrevious = $false
New-Item -ItemType Directory -Path $nextDir -Force | Out-Null
try {
  # Önce bütün dosyaları hazırlayın; başarısız kopyalama mevcut kurulumu değiştirmez.
  Get-ChildItem -LiteralPath (Join-Path $sourceRoot "skills") -Force | ForEach-Object {
    Copy-Item -LiteralPath $_.FullName -Destination $nextDir -Recurse -Force
  }
  $promptsDir = Join-Path $nextDir "prompts"
  New-Item -ItemType Directory -Path $promptsDir -Force | Out-Null
  Get-ChildItem -LiteralPath (Join-Path $sourceRoot "prompts") -Force | ForEach-Object {
    Copy-Item -LiteralPath $_.FullName -Destination $promptsDir -Recurse -Force
  }
  foreach ($file in @("AGENTS.md")) {
    Copy-Item -LiteralPath (Join-Path $sourceRoot $file) -Destination $nextDir -Force
  }
  if (Test-Path -LiteralPath $installDir) {
    Move-Item -LiteralPath $installDir -Destination $previousDir
    $hadPrevious = $true
  }
  Move-Item -LiteralPath $nextDir -Destination $installDir
  Write-Host "KATIP becerileri yerel kaynaktan kuruldu: $installDir"
  Write-Host "Türkçe komut şablonları: prompts/ (ör. /literatur ve /derinarastir)."
} finally {
  if ($hadPrevious -and -not (Test-Path -LiteralPath $installDir) -and (Test-Path -LiteralPath $previousDir)) {
    Move-Item -LiteralPath $previousDir -Destination $installDir
  }
  if (Test-Path -LiteralPath $tempDir) {
    Remove-Item -LiteralPath $tempDir -Recurse -Force
  }
}
