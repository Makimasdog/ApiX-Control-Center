$ErrorActionPreference = 'Stop'
$parent = Get-Process -Id ([int]$env:UPDATE_PID)
$key = 'Software\' + $env:UPDATE_GUID
$user = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($key)
$machine = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($key)
if ($user -and !$machine) {
  $location = $user.GetValue('InstallLocation')
  $scope = '/currentuser'
} elseif ($machine -and !$user) {
  $location = $machine.GetValue('InstallLocation')
  $scope = '/allusers'
} else { exit 1 }
if (!$location -or [IO.Path]::GetFullPath($location).TrimEnd('\') -ne $env:UPDATE_DIR) { exit 1 }
if ($user) { $user.Dispose() }
if ($machine) { $machine.Dispose() }
$file = $env:UPDATE_FILE
$lock = [IO.File]::Open($file, 'Open', 'Read', 'Read')
try {
  if ((Get-FileHash -InputStream $lock -Algorithm SHA256).Hash -ne $env:UPDATE_SHA) { exit 1 }
  [Console]::WriteLine('ready')
  if ([Console]::ReadLine() -ne 'install') { exit 1 }
  if (!$parent.WaitForExit(60000)) { exit 1 }
  try {
    $installer = Start-Process -FilePath $file -ArgumentList @('/S', $scope, '--updated', '--force-run') -PassThru
    $installer.WaitForExit()
    $uninstall = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\' + $env:UPDATE_GUID
    $hive = if ($scope -eq '/currentuser') { [Microsoft.Win32.Registry]::CurrentUser } else { [Microsoft.Win32.Registry]::LocalMachine }
    if ($installer.ExitCode -ne 0 -or $hive.OpenSubKey($uninstall).GetValue('DisplayVersion') -ne $env:UPDATE_VERSION) { throw 'Install failed' }
  } catch {
    Add-Type -AssemblyName System.Windows.Forms
    [void][Windows.Forms.MessageBox]::Show('更新未完成。请重新打开 ApiX 重试，或从官方 Release 手动安装。', 'ApiX')
  }
} finally {
  $lock.Dispose()
  [IO.File]::Delete($file)
  [IO.Directory]::Delete([IO.Path]::GetDirectoryName($file))
}
