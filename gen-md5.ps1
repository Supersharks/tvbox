# 在仓库根目录运行，为所有 json/js/jar 生成同名 .md5 文件
# 用法：powershell -ExecutionPolicy Bypass -File .\gen-md5.ps1

$ErrorActionPreference = 'Stop'
$root = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }

$files = Get-ChildItem -LiteralPath $root -Recurse -File -ErrorAction SilentlyContinue |
  Where-Object {
    $_.Extension -in '.json', '.js', '.jar' -and
    $_.FullName -notmatch '[\\/]\.git[\\/]' -and
    $_.FullName -notmatch '[\\/]node_modules[\\/]'
  }

$utf8 = New-Object System.Text.UTF8Encoding($false)
$count = 0

foreach ($f in $files) {
  $hash = (Get-FileHash -LiteralPath $f.FullName -Algorithm MD5).Hash.ToLower()

  # json 去掉扩展名（box.json → box.md5），js/jar 保留全名（pg.jar → pg.jar.md5）
  $leaf = if ($f.Extension -eq '.json') {
    [IO.Path]::GetFileNameWithoutExtension($f.Name)
  } else {
    $f.Name
  }

  $out = Join-Path $f.DirectoryName ($leaf + '.md5')
  [IO.File]::WriteAllText($out, $hash, $utf8)
  $count++
}

Write-Host "完成：生成/更新 $count 个 md5 文件"