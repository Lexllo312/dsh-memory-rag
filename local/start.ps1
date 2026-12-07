param(
  [string]$EmbedModel = $env:MEMORY_RAG_EMBED_MODEL,
  [string]$RerankModel = $env:MEMORY_RAG_RERANK_MODEL,
  [int]$Port = 19191,
  [string]$Device = 'auto',
  [string]$Dtype = 'auto',
  [switch]$Lazy
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$python = Join-Path $here '.venv\Scripts\python.exe'
if (-not (Test-Path $python)) { $python = 'python' }

$serverArgs = @((Join-Path $here 'server.py'), '--port', $Port, '--device', $Device, '--dtype', $Dtype)
if ($Lazy) { $serverArgs += '--lazy' }
if ($EmbedModel) { $serverArgs += @('--embed-model', $EmbedModel) }
if ($RerankModel) { $serverArgs += @('--rerank-model', $RerankModel) }

Write-Host "python: $python"
Write-Host "embed : $EmbedModel"
Write-Host "rerank: $RerankModel"
& $python @serverArgs
