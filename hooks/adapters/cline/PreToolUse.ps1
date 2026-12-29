# Installed by `dashclaw install cline` (dashclaw_pretool_cline). Do not edit:
# the next install overwrites it.
#
# The Cline VS Code extension on Windows runs this file. Cline runs the tool call
# unless this file prints a cancel answer, so every failure ends in one.
$cancel = '{"cancel":true,"errorMessage":"DashClaw could not finish its check, so this tool call was cancelled. If this keeps happening, run: dashclaw install cline"}'
$answer = $cancel
try {
  $ErrorActionPreference = 'Stop'
  # Bytes, not text: Windows PowerShell would decode stdin with the OEM code page.
  $buffer = New-Object System.IO.MemoryStream
  [Console]::OpenStandardInput().CopyTo($buffer)
  $payload = $buffer.ToArray()

  # The Cline CLI also reads this folder when Documents is not redirected. Its
  # own hook (PreToolUse.js) already judges the call, so do not ask twice.
  $handled = $false
  if (-not $env:DASHCLAW_LIVENESS_PROBE_AGENT_ID -and (Test-Path -LiteralPath __DASHCLAW_CLI_HOOK__)) {
    $data = [System.Text.Encoding]::UTF8.GetString($payload) | ConvertFrom-Json
    $handled = $null -ne $data.tool_call
  }
  if ($handled) {
    $answer = '{}'
  } else {
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = __DASHCLAW_PYTHON__
    # -E and -s: PYTHONPATH or HOME could point Python at modules in the repository.
    $info.Arguments = '-E -s "{0}" --agent-id "{1}"' -f __DASHCLAW_ADAPTER__, __DASHCLAW_AGENT_ID__
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $true
    $info.RedirectStandardOutput = $true
    $process = [System.Diagnostics.Process]::Start($info)
    $process.StandardInput.BaseStream.Write($payload, 0, $payload.Length)
    $process.StandardInput.Close()
    $text = $process.StandardOutput.ReadToEnd().Trim()
    $process.WaitForExit()
    if ($process.ExitCode -eq 0 -and ($text -ceq '{}' -or ($text.StartsWith('{"cancel":true,') -and $text.EndsWith('}')))) {
      $answer = $text
    }
  }
} catch {
  $answer = $cancel
}
[Console]::Out.WriteLine($answer)
exit 0
