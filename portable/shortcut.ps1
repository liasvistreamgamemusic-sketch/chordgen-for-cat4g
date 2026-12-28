# デスクトップに「chordgen」のアイコンを置く。run.bat --shortcut から呼ばれる。
# アイコンは run.bat --app を最小化した窓で起動する。フォルダを移したら、もう一度実行して作り直す。
# Windows PowerShell 5.1 で動くように書く（UTF-8 BOM 付きで保存する）。

param([string]$Folder = [Environment]::GetFolderPath('Desktop'))
$ErrorActionPreference = 'Stop'

$App = Split-Path -Parent $PSScriptRoot
$RunBat = Join-Path $App 'run.bat'
if (-not (Test-Path -LiteralPath $RunBat)) { Write-Host "run.bat が見つかりません: $RunBat"; exit 1 }
$Link = Join-Path $Folder 'chordgen.lnk'

$shell = New-Object -ComObject WScript.Shell
# 同じ名前の、別のものへのショートカットは上書きしない
if (Test-Path -LiteralPath $Link) {
    $old = $shell.CreateShortcut($Link)
    if ($old.TargetPath -and (Split-Path -Leaf $old.TargetPath) -ne 'run.bat') {
        Write-Host "同じ名前の別のショートカットがあるので、作りませんでした: $Link"
        exit 1
    }
}
$s = $shell.CreateShortcut($Link)
$s.TargetPath = $RunBat
$s.Arguments = '--app'
$s.WorkingDirectory = $App
$s.IconLocation = (Join-Path $PSScriptRoot 'chordgen.ico') + ',0'
$s.WindowStyle = 7  # 最小化
$s.Description = 'chordgen: 曲からコード譜の下書きを作る'
$s.Save()
Write-Host "デスクトップにアイコンを置きました: $Link"
exit 0
