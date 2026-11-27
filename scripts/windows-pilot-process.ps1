function Normalize-RouterPath([string]$Value) {
  return ([string]$Value).Replace('\', '/').ToLowerInvariant()
}

function Get-RouterProcessRecord([int]$ProcessId) {
  if ($ProcessId -le 0) { return $null }
  $process = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessId" -ErrorAction SilentlyContinue
  if (-not $process) { return $null }
  $creation = [DateTime]$process.CreationDate
  return [pscustomobject]@{
    ProcessId = [int]$process.ProcessId
    ParentProcessId = [int]$process.ParentProcessId
    Name = [string]$process.Name
    ExecutablePath = [string]$process.ExecutablePath
    CommandLine = [string]$process.CommandLine
    Identity = $creation.ToUniversalTime().Ticks.ToString()
  }
}

function Get-RouterProcessCommandLine([int]$ProcessId) {
  $process = Get-RouterProcessRecord $ProcessId
  if (-not $process) { return '' }
  return $process.CommandLine
}

function Get-RouterProcessIdentity([int]$ProcessId) {
  $process = Get-RouterProcessRecord $ProcessId
  if (-not $process) { return '' }
  return $process.Identity
}

function Get-RouterCommandLineArguments([string]$CommandLine) {
  $arguments = New-Object System.Collections.Generic.List[string]
  foreach ($match in [regex]::Matches([string]$CommandLine, '(?<quoted>"[^"]*")|(?<bare>\S+)')) {
    $value = $match.Value
    if ($match.Groups['quoted'].Success) {
      $value = $value.Substring(1, $value.Length - 2)
    }
    $arguments.Add($value)
  }
  return [array]$arguments
}

function Test-RouterOwnerCommandLine(
  [string]$CommandLine,
  [ValidateSet('api', 'router')][string]$Kind,
  [string]$RouterPath
) {
  $arguments = @(Get-RouterCommandLineArguments $CommandLine)
  if ($arguments.Count -lt 2) { return $false }
  $scriptName = if ($Kind -eq 'api') { 'api-forwarder.mjs' } else { 'router.mjs' }
  $expectedScript = Normalize-RouterPath (Join-Path $RouterPath "src\$scriptName")
  return (Normalize-RouterPath $arguments[1]) -eq $expectedScript
}

function Test-RouterOwnerProcess(
  [int]$ProcessId,
  [ValidateSet('api', 'router')][string]$Kind,
  [string]$RouterPath,
  [string]$ExpectedIdentity
) {
  $process = Get-RouterProcessRecord $ProcessId
  if (-not $process -or $process.Name -ne 'node.exe') { return $false }
  if ($ExpectedIdentity -and $process.Identity -ne $ExpectedIdentity) { return $false }
  return Test-RouterOwnerCommandLine $process.CommandLine $Kind $RouterPath
}

function Get-RouterListenerState([string]$StatePath, [string]$RouterPath) {
  $connections = @(Get-NetTCPConnection -State Listen -LocalPort 4202,4211 -ErrorAction SilentlyContinue)
  $apiConnection = $connections | Where-Object LocalPort -eq 4211 | Select-Object -First 1
  $routerConnection = $connections | Where-Object LocalPort -eq 4202 | Select-Object -First 1
  $apiProcessId = if ($apiConnection) { [int]$apiConnection.OwningProcess } else { 0 }
  $routerProcessId = if ($routerConnection) { [int]$routerConnection.OwningProcess } else { 0 }
  $apiReady = $apiProcessId -gt 0 -and (Test-RouterOwnerProcess $apiProcessId 'api' $RouterPath)
  $routerReady = $routerProcessId -gt 0 -and (Test-RouterOwnerProcess $routerProcessId 'router' $RouterPath)
  return [pscustomobject]@{
    ApiProcessId = $apiProcessId
    RouterProcessId = $routerProcessId
    ApiReady = $apiReady
    RouterReady = $routerReady
    PairReady = $apiReady -and $routerReady
    AnyExpected = $apiReady -or $routerReady
    PortConflict = ($apiProcessId -gt 0 -and -not $apiReady) -or ($routerProcessId -gt 0 -and -not $routerReady)
  }
}

# Windows PowerShell 5.1 cannot reliably materialize a generic List through the
# array subexpression operator in a function return. Convert the finite list
# with an explicit array cast instead, preserving zero/one/many cardinalities.
function ConvertTo-RouterProcessArray($Items) {
  if ($null -eq $Items) { return [object[]]@() }
  return [array]$Items
}
function Get-VerifiedRouterProcessIds([string]$StatePath, [string]$RouterPath) {
  $records = New-Object System.Collections.Generic.List[object]
  $pidsJsonPath = Join-Path $StatePath 'pids.json'
  if (Test-Path -LiteralPath $pidsJsonPath) {
    try {
      $parsed = Get-Content -LiteralPath $pidsJsonPath -Raw | ConvertFrom-Json
      foreach ($record in @($parsed.processes)) {
        if (Test-RouterOwnerProcess ([int]$record.pid) ([string]$record.kind) $RouterPath ([string]$record.identity)) {
          $records.Add($record)
        }
      }
    } catch {
      throw ('Invalid router pid state: ' + $_.Exception.Message)
    }
  }
  $listeners = Get-RouterListenerState $StatePath $RouterPath
  foreach ($item in @(
    @{ pid = $listeners.ApiProcessId; kind = 'api' },
    @{ pid = $listeners.RouterProcessId; kind = 'router' }
  )) {
    if ($item.pid -gt 0 -and (Test-RouterOwnerProcess $item.pid $item.kind $RouterPath) -and -not ($records | Where-Object pid -eq $item.pid)) {
      $records.Add([pscustomobject]@{ pid = $item.pid; kind = $item.kind; identity = (Get-RouterProcessIdentity $item.pid) })
    }
  }
  return ConvertTo-RouterProcessArray $records
}

function Test-RouterHasPersistedProcessState([string]$StatePath) {
  return (Test-Path -LiteralPath (Join-Path $StatePath 'pids.json')) -or
    (Test-Path -LiteralPath (Join-Path $StatePath 'pids.txt'))
}
function Stop-VerifiedProcessTree([int]$RootProcessId, [string]$ExpectedPattern) {
  if ($RootProcessId -le 0) { return }
  $root = Get-RouterProcessRecord $RootProcessId
  if (-not $root) { return }
  if ($ExpectedPattern -and $root.CommandLine -notmatch $ExpectedPattern) {
    throw 'Refusing to terminate a process tree that does not match the expected launcher.'
  }
  $identities = @{}
  $identities[$root.ProcessId] = $root.Identity
  $deadline = (Get-Date).AddSeconds(20)
  do {
    $processes = @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CreationDate,Name,CommandLine)
    do {
      $added = $false
      foreach ($process in $processes) {
        $processId = [int]$process.ProcessId
        if ($identities.ContainsKey($processId)) { continue }
        if ($identities.ContainsKey([int]$process.ParentProcessId)) {
          $identities[$processId] = ([DateTime]$process.CreationDate).ToUniversalTime().Ticks.ToString()
          $added = $true
        }
      }
    } while ($added)
    $alive = @()
    foreach ($processId in @($identities.Keys)) {
      $record = Get-RouterProcessRecord $processId
      if ($record -and $record.Identity -eq $identities[$processId]) { $alive += $record }
    }
    if ($alive.Count -eq 0) { return }
    foreach ($record in @($alive | Sort-Object ProcessId -Descending)) {
      try { [System.Diagnostics.Process]::GetProcessById($record.ProcessId).Kill() } catch { }
    }
    Start-Sleep -Milliseconds 250
  } while ((Get-Date) -lt $deadline)

  $remaining = @()
  foreach ($processId in @($identities.Keys)) {
    $record = Get-RouterProcessRecord $processId
    if ($record -and $record.Identity -eq $identities[$processId]) { $remaining += $processId }
  }
  if ($remaining.Count -gt 0) {
    throw ('Verified process tree did not terminate: ' + ($remaining -join ','))
  }
}

function Stop-RouterOwnedProcesses([string]$StatePath, [string]$RouterPath) {
  $records = @(Get-VerifiedRouterProcessIds $StatePath $RouterPath)
  $identities = @{}
  foreach ($record in $records) {
    $identity = Get-RouterProcessIdentity ([int]$record.pid)
    if ($identity -and (-not $record.identity -or $identity -eq $record.identity)) {
      $identities[[int]$record.pid] = $identity
      try { Stop-VerifiedProcessTree ([int]$record.pid) $null } catch { }
    }
  }
  $deadline = (Get-Date).AddSeconds(10)
  do {
    $current = Get-RouterListenerState $StatePath $RouterPath
    $stillAlive = @()
    foreach ($processId in @($identities.Keys)) {
      $record = Get-RouterProcessRecord $processId
      if ($record -and $record.Identity -eq $identities[$processId]) { $stillAlive += $processId }
    }
    if (-not $current.ApiProcessId -and -not $current.RouterProcessId -and $stillAlive.Count -eq 0) { break }
    Start-Sleep -Milliseconds 250
  } while ((Get-Date) -lt $deadline)
  if ($current.ApiProcessId -or $current.RouterProcessId -or $stillAlive.Count -gt 0) {
    throw 'Verified router processes did not stop within 10 seconds.'
  }
  foreach ($name in @('pids.json', 'pids.txt')) {
    $path = Join-Path $StatePath $name
    if (Test-Path -LiteralPath $path) { [System.IO.File]::Delete($path) }
  }
}

function Invoke-RouterHealthProbe([int]$Port = 4202) {
  $status = 0
  $raw = ''
  try {
    $response = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/health" -UseBasicParsing -TimeoutSec 5
    $status = [int]$response.StatusCode
    $raw = [string]$response.Content
  } catch {
    $exception = $_.Exception
    if ($exception.Response) { $status = [int]$exception.Response.StatusCode }
    $raw = [string]$_.ErrorDetails.Message
    if (-not $raw -and $exception.Response) {
      try {
        $reader = New-Object System.IO.StreamReader($exception.Response.GetResponseStream())
        try { $raw = $reader.ReadToEnd() } finally { $reader.Dispose() }
      } catch { $raw = '' }
    }
  }
  $payload = $null
  if ($raw) { try { $payload = $raw | ConvertFrom-Json } catch { $payload = $null } }
  return [pscustomobject]@{
    HttpStatus = $status
    Payload = $payload
    ServiceAlive = [bool]($payload -and $payload.service -eq 'codex-router')
    Healthy = [bool]($status -eq 200 -and $payload -and $payload.ok -eq $true)
  }
}

function Wait-RouterServiceAlive([int]$TimeoutSeconds = 30) {
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  do {
    $probe = Invoke-RouterHealthProbe 4202
    if ($probe.ServiceAlive) { return $probe }
    Start-Sleep -Seconds 1
  } while ((Get-Date) -lt $deadline)
  return $probe
}

function Wait-RouterHealth([int]$TimeoutSeconds = 30) {
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  do {
    $probe = Invoke-RouterHealthProbe 4202
    if ($probe.Healthy) { return $probe }
    Start-Sleep -Milliseconds 500
  } while ((Get-Date) -lt $deadline)
  return $probe
}