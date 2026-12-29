# Installed by `dashclaw install cline` (dashclaw_posttool_cline). Do not edit:
# the next install overwrites it.
#
# Reports the outcome of a call that already ran. It prints nothing, because a
# Cline post hook could cancel the run, and reporting must never do that.
try {
  $ErrorActionPreference = 'Stop'
  $buffer = New-Object System.IO.MemoryStream
  [Console]::OpenStandardInput().CopyTo($buffer)
  $payload = $buffer.ToArray()
  # The Cline CLI reports through its own PostToolUse.js.
  $handled = $false
  if (Test-Path -LiteralPath __DASHCLAW_CLI_HOOK__) {
    $data = [System.Text.Encoding]::UTF8.GetString($payload) | ConvertFrom-Json
    $handled = $null -ne $data.tool_result
  }
  if (-not $handled) {
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = __DASHCLAW_PYTHON__
    $info.Arguments = '-E -s "{0}" --agent-id "{1}"' -f __DASHCLAW_ADAPTER__, __DASHCLAW_AGENT_ID__
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $true
    $process = [System.Diagnostics.Process]::Start($info)
    $process.StandardInput.BaseStream.Write($payload, 0, $payload.Length)
    $process.StandardInput.Close()
    [void]$process.WaitForExit(20000)
  }
} catch { }
exit 0
