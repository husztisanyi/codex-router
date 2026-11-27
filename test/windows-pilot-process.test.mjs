import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const helperPath = path.join(root, "scripts", "windows-pilot-process.ps1");
const helperSource = readFileSync(helperPath, "utf8");
const windowsPowerShell = path.join(
  process.env.SystemRoot || String.raw`C:\Windows`,
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe",
);
const ps51Guard = "if ([string]$PSVersionTable.PSVersion -notmatch '^5\\.1\\.') { throw 'Windows PowerShell 5.1 is required.' }";

function quotePowerShell(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

test("the canonical router process helper parses in Windows PowerShell 5.1", { skip: process.platform !== "win32" }, () => {
  const target = quotePowerShell(helperPath);
  const command = [
    ps51Guard,
    "$tokens = $null; $errors = $null",
    `[System.Management.Automation.Language.Parser]::ParseFile(${target}, [ref]$tokens, [ref]$errors) | Out-Null`,
    "if ($errors.Count) { $errors | ForEach-Object { $_.Message }; exit 1 }",
  ].join("; ");
  execFileSync(windowsPowerShell, [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    command,
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
});

test("the canonical helper preserves zero, one, and many process records under Windows PowerShell 5.1", { skip: process.platform !== "win32" }, () => {
  const target = quotePowerShell(helperPath);
  const command = `
${ps51Guard}
$ErrorActionPreference = 'Stop'
. ${target}
function Get-RouterListenerState([string]$StatePath, [string]$RouterPath) {
  return [pscustomobject]@{
    ApiProcessId = 0
    RouterProcessId = 0
    ApiReady = $false
    RouterReady = $false
    PairReady = $false
    AnyExpected = $false
    PortConflict = $false
  }
}
function Test-RouterOwnerProcess([int]$ProcessId, [string]$Kind, [string]$RouterPath, [string]$ExpectedIdentity) {
  return $true
}
function Get-RouterProcessIdentity([int]$ProcessId) {
  return 'identity-' + $ProcessId
}
$temp = Join-Path $env:TEMP ('codex-router-ps51-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temp | Out-Null
try {
  $cases = [ordered]@{
    empty = @()
    one = @([pscustomobject]@{ pid = 101; kind = 'api'; identity = 'identity-101' })
    many = @(
      [pscustomobject]@{ pid = 201; kind = 'api'; identity = 'identity-201' }
      [pscustomobject]@{ pid = 202; kind = 'router'; identity = 'identity-202' }
      [pscustomobject]@{ pid = 203; kind = 'api'; identity = 'identity-203' }
    )
  }
  $counts = [ordered]@{}
  foreach ($name in $cases.Keys) {
    $document = [pscustomobject]@{ version = 1; processes = @($cases[$name]) }
    $document | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $temp 'pids.json') -Encoding utf8
    $actual = @(Get-VerifiedRouterProcessIds $temp 'C:\\fixture\\router')
    $counts[$name] = $actual.Count
  }
  Remove-Item -LiteralPath (Join-Path $temp 'pids.json') -Force
  $pidsState = [ordered]@{}
  $pidsState.none = Test-RouterHasPersistedProcessState $temp
  Set-Content -LiteralPath (Join-Path $temp 'pids.json') -Value '{}' -Encoding ascii
  $pidsState.json = Test-RouterHasPersistedProcessState $temp
  Remove-Item -LiteralPath (Join-Path $temp 'pids.json') -Force
  Set-Content -LiteralPath (Join-Path $temp 'pids.txt') -Value '101' -Encoding ascii
  $pidsState.txt = Test-RouterHasPersistedProcessState $temp
  [pscustomobject]@{ counts = $counts; pidsState = $pidsState } | ConvertTo-Json -Depth 4 -Compress
} finally {
  Remove-Item -LiteralPath $temp -Recurse -Force
}
`;
  const output = execFileSync(windowsPowerShell, [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    command,
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.deepEqual(JSON.parse(output.trim()), {
    counts: { empty: 0, one: 1, many: 3 },
    pidsState: { none: false, json: true, txt: true },
  });
});

test("owner proof matches only the exact Node script argument", { skip: process.platform !== "win32" }, () => {
  const target = quotePowerShell(helperPath);
  const command = `
${ps51Guard}
$ErrorActionPreference = 'Stop'
. ${target}
$router = 'C:\\fixture\\router'
$expectedRouter = Join-Path $router 'src\\router.mjs'
$good = '"C:\\Program Files\\nodejs\\node.exe" "' + $expectedRouter + '"'
$backup = '"C:\\Program Files\\nodejs\\node.exe" "' + $expectedRouter + '.bak"'
$argumentOnly = '"C:\\Program Files\\nodejs\\node.exe" "' + (Join-Path $router 'src\\helper.mjs') + '" "' + $expectedRouter + '"'
$optionFirst = '"C:\\Program Files\\nodejs\\node.exe" -e "' + $expectedRouter + '"'
[ordered]@{
  good = Test-RouterOwnerCommandLine $good 'router' $router
  backup = Test-RouterOwnerCommandLine $backup 'router' $router
  argumentOnly = Test-RouterOwnerCommandLine $argumentOnly 'router' $router
  optionFirst = Test-RouterOwnerCommandLine $optionFirst 'router' $router
} | ConvertTo-Json -Compress
`;
  const output = execFileSync(windowsPowerShell, [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    command,
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.deepEqual(JSON.parse(output.trim()), {
    good: true,
    backup: false,
    argumentOnly: false,
    optionFirst: false,
  });
});

test("the canonical helper uses the Windows PowerShell 5.1-safe list conversion", () => {
  assert.doesNotMatch(helperSource, /return @\(\$records\)/);
  assert.doesNotMatch(helperSource, /\[object\[\]\]@\(\$Items\)/);
  assert.match(helperSource, /function ConvertTo-RouterProcessArray/);
  assert.match(helperSource, /return \[array\]\$Items/);
  assert.match(helperSource, /return ConvertTo-RouterProcessArray \$records/);
  assert.doesNotMatch(helperSource, /\.Contains\(\$expectedScript\)/);
});