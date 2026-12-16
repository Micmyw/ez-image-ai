@echo off
setlocal
pushd "%~dp0..\..\.." || exit /b 1
node tooling\growth-reports\pvuv-dashboard\dashboard.mjs
if errorlevel 1 pause
popd
endlocal
