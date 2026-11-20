; ==============================================================================
; BOKI 安装程序（NSIS 3 / Unicode）
;
; 由 scripts/build-package.mjs 生成 build\installer-vars.nsh 后调用 makensis。
; 安装页（开发者/联系方式/logo）来自 installer-hooks.nsh 的 customWelcomePage，
; 其中的值同样由 build-package.mjs 依仓库根 .env 重写。
;
; 与旧 Electron 安装包的差异：应用主体是 resources\server（node 后端）+ 轻壳
; BOKI.exe（WinForms + 系统 WebView2），不再随包 Electron 运行时。
; ==============================================================================

; 压缩与 Unicode 必须在任何 !include / File 之前设定：
; installer-hooks.nsh 的页面函数里有 File（安装页 logo），一旦先编译进去，
; SetCompressor 会报 "can't change compressor after data already got compressed"。
Unicode true
SetCompressor /SOLID lzma
SetCompressorDictSize 64

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "FileFunc.nsh"
!include "installer-hooks.nsh"

!ifndef APP_VERSION
  !define APP_VERSION "1.1.2"
!endif
!ifndef APP_PUBLISHER
  !define APP_PUBLISHER "西安市未央区鹏云智码软件开发部（个体工商户）"
!endif
!ifndef STAGE_DIR
  !define STAGE_DIR "stage-shell"
!endif
!ifndef OUT_FILE
  !define OUT_FILE "release\BOKI-Setup-${APP_VERSION}.exe"
!endif

Name "BOKI 开源财务软件"
OutFile "${OUT_FILE}"
InstallDir "$PROGRAMFILES64\BOKI"
InstallDirRegKey HKLM "Software\BOKI" "InstallDir"
RequestExecutionLevel admin

Icon "build\icon.ico"
UninstallIcon "build\icon.ico"

VIProductVersion "${APP_VERSION}.0"
VIAddVersionKey /LANG=2052 "ProductName" "BOKI 开源财务软件"
VIAddVersionKey /LANG=2052 "CompanyName" "${APP_PUBLISHER}"
VIAddVersionKey /LANG=2052 "FileDescription" "BOKI 开源财务软件 安装程序"
VIAddVersionKey /LANG=2052 "FileVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=2052 "LegalCopyright" "Copyright © ${APP_PUBLISHER}"

!define MUI_ICON "build\icon.ico"
!define MUI_UNICON "build\icon.ico"
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "欢迎安装 BOKI 开源财务软件"
!define MUI_WELCOMEPAGE_TEXT "本向导将引导您完成 BOKI 开源财务软件的安装。$\r$\n$\r$\n软件为本地部署：数据保存在 C:\ProgramData\BOKI，卸载不会删除账套数据。"
!define MUI_FINISHPAGE_RUN "$INSTDIR\BOKI.exe"
!define MUI_FINISHPAGE_RUN_TEXT "立即启动 BOKI"

; —— 页面流：开发者信息 → 欢迎 → 安装目录 → 安装 → 完成 ——
!insertmacro customWelcomePage
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"

Section "BOKI 开源财务软件" SEC_MAIN
  SectionIn RO
  ; 旧版是 Electron 壳，装在同一个 $INSTDIR。先静默卸载旧版，
  ; 否则 electron.exe / locales 等 370 MB 残留会一直占着安装目录，
  ; 控制面板里也会留下两条卸载记录。
  nsExec::ExecToLog 'taskkill /F /T /IM BOKI.exe'
  Sleep 800
  IfFileExists "$INSTDIR\Uninstall BOKI.exe" 0 old_shell_done
  DetailPrint "正在卸载旧版本…"
  ExecWait '"$INSTDIR\Uninstall BOKI.exe" /S _?=$INSTDIR'
old_shell_done:
  ; 旧卸载器缺失时也清掉可识别的 Electron 运行时痕迹（幂等，不存在时静默跳过）
  RMDir /r "$INSTDIR\locales"
  Delete "$INSTDIR\electron.exe"
  Delete "$INSTDIR\chrome_100_percent.pak"
  Delete "$INSTDIR\chrome_200_percent.pak"
  Delete "$INSTDIR\icudtl.dat"
  Delete "$INSTDIR\resources.pak"
  Delete "$INSTDIR\snapshot_blob.bin"
  Delete "$INSTDIR\v8_context_snapshot.bin"
  Delete "$INSTDIR\ffmpeg.dll"
  Delete "$INSTDIR\libEGL.dll"
  Delete "$INSTDIR\libGLESv2.dll"
  Delete "$INSTDIR\d3dcompiler_47.dll"
  Delete "$INSTDIR\dxcompiler.dll"
  Delete "$INSTDIR\dxil.dll"
  Delete "$INSTDIR\vk_swiftshader.dll"
  Delete "$INSTDIR\vulkan-1.dll"
  Delete "$INSTDIR\vk_swiftshader_icd.json"
  Delete "$INSTDIR\LICENSES.chromium.html"
  Delete "$INSTDIR\LICENSE.electron.txt"
  Delete "$INSTDIR\resources\app.asar"
  Delete "$INSTDIR\resources\default_app.asar"

  SetOutPath "$INSTDIR"
  ; 轻壳 + WebView2 运行库 + resources\server、resources\web
  File /r "${STAGE_DIR}\*.*"

  WriteUninstaller "$INSTDIR\uninstall.exe"

  SetRegView 64
  WriteRegStr HKLM "Software\BOKI" "InstallDir" "$INSTDIR"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\BOKI" "DisplayName" "BOKI 开源财务软件"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\BOKI" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\BOKI" "Publisher" "${APP_PUBLISHER}"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\BOKI" "DisplayIcon" "$INSTDIR\BOKI.exe,0"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\BOKI" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\BOKI" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\BOKI" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegDWORD HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\BOKI" "NoModify" 1
  WriteRegDWORD HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\BOKI" "NoRepair" 1

  CreateShortcut "$DESKTOP\BOKI.lnk" "$INSTDIR\BOKI.exe" "" "$INSTDIR\icon.ico" 0
  CreateDirectory "$SMPROGRAMS\BOKI"
  CreateShortcut "$SMPROGRAMS\BOKI\BOKI 开源财务软件.lnk" "$INSTDIR\BOKI.exe" "" "$INSTDIR\icon.ico" 0
  CreateShortcut "$SMPROGRAMS\BOKI\卸载 BOKI.lnk" "$INSTDIR\uninstall.exe"

  ; —— WebView2 运行时：系统已装则跳过；未装时用随包的在线安装器静默安装 ——
  ReadRegStr $0 HKLM "SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
  StrCmp $0 "" 0 wv2_done
  ReadRegStr $0 HKCU "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
  StrCmp $0 "" 0 wv2_done
  IfFileExists "$INSTDIR\MicrosoftEdgeWebview2Setup.exe" 0 wv2_done
  DetailPrint "正在安装 WebView2 运行时…"
  ExecWait '"$INSTDIR\MicrosoftEdgeWebview2Setup.exe" /silent /install'
wv2_done:

  ; 安装目录加入 Defender 排除项（首次启动扫描数万个小文件，无排除会拖到数分钟）
  !insertmacro customInstall
SectionEnd

Section "Uninstall"
  ; 运行中的主程序会锁文件：先结束，再删
  nsExec::ExecToLog 'taskkill /F /T /IM BOKI.exe'
  Sleep 800

  Delete "$DESKTOP\BOKI.lnk"
  Delete "$SMPROGRAMS\BOKI\BOKI 开源财务软件.lnk"
  Delete "$SMPROGRAMS\BOKI\卸载 BOKI.lnk"
  RMDir "$SMPROGRAMS\BOKI"

  RMDir /r "$INSTDIR"

  SetRegView 64
  DeleteRegKey HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\BOKI"
  DeleteRegKey HKLM "Software\BOKI"

  ; 卸载同步移除 Defender 排除项（账套数据在 ProgramData，不受影响）
  !insertmacro customUnInstall
SectionEnd
