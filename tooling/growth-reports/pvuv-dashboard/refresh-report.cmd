@echo off
setlocal
pushd "%~dp0..\..\.." || exit /b 1
echo Updating EzImageAI analytics from PVUV. Please keep this window open.
node tooling\growth-reports\pvuv-dashboard\report.mjs
if errorlevel 1 (
  popd
  if /i not "%~1"=="--no-open" pause
  exit /b 1
)
if /i not "%~1"=="--no-open" start "" "output\playwright\ezimageai-pvuv\EzImageAI-Report.html"
popd
endlocal
