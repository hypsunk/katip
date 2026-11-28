@echo off
setlocal EnableExtensions
cd /d "%~dp0"

rem KATIP'i kendi konsol penceresinde ac.
rem Explorer'dan cift tiklandiginda Windows zaten "cmd /c <betik>" ile ayri bir
rem pencere acar; o durumda ikinci bir pencere acmayiz. Etkilesimli bir komut
rem satirindan veya baska bir betikten cagrildiysa pencereyi biz acariz.
rem
rem Secenekler:
rem   baslat.bat            yeni oturum (varsayilan)
rem   baslat.bat devam      son oturuma devam eder
rem   baslat.bat yeni       yeni oturum
rem   baslat.bat <bayrak>   bayragi KATIP'e oldugu gibi gecirir (or. --resume)
rem   baslat.bat "<metin>"  yeni oturumda ilk istem olarak gonderir
if defined KATIP_ARGS_READY goto args_ready
set "KATIP_SESSION=--new-session"
set "KATIP_PASS=%*"
set "KATIP_FIRST=%~1"

if /i "%KATIP_FIRST%"=="devam" goto arg_devam
if /i "%KATIP_FIRST%"=="yeni" goto arg_yeni
rem KATIP'in kendi oturum bayraklari verildi; varsayilani eklemeyelim.
if "%KATIP_FIRST:~0,1%"=="-" goto args_ready
goto args_ready

:arg_devam
set "KATIP_SESSION="
set "KATIP_PASS=--continue"
goto args_ready

:arg_yeni
set "KATIP_PASS="

:args_ready
set "KATIP_ARGS_READY=1"

rem Alt pencere argumanlari komut satirindan degil, devralinan ortamdan alir;
rem boylece tirnakli istemler yeniden ayristirilmaz.
if not defined KATIP_IN_WINDOW (
  echo %CMDCMDLINE% | find /i " /c " >nul
  if errorlevel 1 (
    set "KATIP_IN_WINDOW=1"
    start "KATIP" "%~f0"
    exit /b 0
  )
)

title KATIP

where node >nul 2>nul
if errorlevel 1 (
  echo [HATA] Node.js bulunamadi. https://nodejs.org adresinden Node.js 22.22 veya uzerini kurun.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo [1/2] Bagimliliklar kuruluyor...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo [HATA] npm install basarisiz oldu.
    pause
    exit /b 1
  )
)

if not exist "dist\index.js" (
  echo [2/2] Proje derleniyor...
  call npm run build
  if errorlevel 1 (
    echo [HATA] Derleme basarisiz oldu.
    pause
    exit /b 1
  )
)

node bin\katip.js %KATIP_SESSION% %KATIP_PASS%

if errorlevel 1 (
  echo.
  echo KATIP hata koduyla kapandi.
  pause
)
endlocal
