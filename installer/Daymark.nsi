# -*- coding: utf-8 -*-
Unicode true
SetCompressor /SOLID zlib
SetDateSave off
RequestExecutionLevel user
ManifestDPIAware true
Name "Daymark"
Caption "Daymark Setup"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\Daymark"

!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "x64.nsh"

!define APP_ID "{79BE0CB5-C94C-4071-97D8-99C85E31029C}"
!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Daymark-${APP_ID}"
!define MUI_ICON "${APP_ICON}"
!define MUI_UNICON "${APP_ICON}"
!define MUI_WELCOMEPAGE_TITLE "Install Daymark"
!define MUI_WELCOMEPAGE_TEXT "Daymark brings your spending, savings plans, and budgets together on this PC.$\r$\n$\r$\nSetup installs Daymark for your Windows account and adds it to the Start menu."
!define MUI_FINISHPAGE_TITLE "Daymark is installed"
!define MUI_FINISHPAGE_TEXT "Open Daymark from the Start menu."
!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
VIProductVersion "${VERSION}.0"
VIAddVersionKey /LANG=1033 "ProductName" "Daymark"
VIAddVersionKey /LANG=1033 "FileDescription" "Daymark per-user setup"
VIAddVersionKey /LANG=1033 "FileVersion" "${VERSION}"
VIAddVersionKey /LANG=1033 "ProductVersion" "${VERSION}"
VIAddVersionKey /LANG=1033 "CompanyName" "Daymark"
VIAddVersionKey /LANG=1033 "LegalCopyright" "Daymark contributors"

Var Upgrade
Var PendingApp
Var PendingUninstaller

!macro Scope
    SetShellVarContext current
    SetRegView 64
    ; Never use a destination supplied by /D, the registry or a shortcut.
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\Daymark"
!macroend

!macro StopWithError message
    MessageBox MB_OK|MB_ICONSTOP "${message}" /SD IDOK
    SetErrorLevel 2
    Abort
!macroend

; A reparse point could redirect an install, upgrade or uninstall outside its
; own directory. Inspect attributes even for dangling directory junctions.
!macro CheckPath path
    System::Call 'kernel32::GetFileAttributesW(w "${path}") i .r0'
    ${If} $0 != -1
        IntOp $1 $0 & 0x400
        ${If} $1 != 0
            !insertmacro StopWithError "Daymark found a redirected installation path. Setup stopped before changing any files."
        ${EndIf}
    ${EndIf}
!macroend

!macro VerifyPaths
    !insertmacro Scope
    !insertmacro CheckPath "$LOCALAPPDATA\Programs"
    !insertmacro CheckPath "$INSTDIR"
    !insertmacro CheckPath "$INSTDIR\Daymark.exe"
    !insertmacro CheckPath "$INSTDIR\Uninstall.exe"
    !insertmacro CheckPath "$INSTDIR\Daymark.install-id"
    !insertmacro CheckPath "$SMPROGRAMS\Daymark.lnk"
!macroend

!macro VerifyOwner
    ReadRegStr $2 HKCU "${UNINSTALL_KEY}" "InstallLocation"
    ReadRegStr $3 HKCU "${UNINSTALL_KEY}" "DaymarkInstallID"
    ClearErrors
    FileOpen $0 "$INSTDIR\Daymark.install-id" r
    ${If} ${Errors}
        !insertmacro StopWithError "Daymark could not verify ownership of its installation folder."
    ${EndIf}
    FileRead $0 $1
    FileClose $0
    ${If} $2 != $INSTDIR
    ${OrIf} $3 != "${APP_ID}"
    ${OrIf} $1 != "${APP_ID}"
        !insertmacro StopWithError "Daymark found an installation it could not verify. Its files were left in place."
    ${EndIf}
!macroend

!macro SetupMutex
    System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\DaymarkSetup-${APP_ID}") p .r0 ?e'
    Pop $1
    ${If} $0 == 0
    ${OrIf} $1 == 183
        !insertmacro StopWithError "Another Daymark setup or uninstall is already open."
    ${EndIf}
!macroend

Function CheckInstall
    !insertmacro VerifyPaths
    ${IfNot} ${RunningX64}
        !insertmacro StopWithError "Daymark needs a 64-bit version of Windows."
    ${EndIf}
    StrCpy $Upgrade 0
    System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR") i .r0'
    ${If} $0 != -1
        !insertmacro VerifyOwner
        StrCpy $Upgrade 1
    ${Else}
        ; ERROR_FILE_NOT_FOUND is the only clean fresh-install result.
        System::Call 'advapi32::RegOpenKeyExW(p 0x80000001, w "${UNINSTALL_KEY}", i 0, i 0x20119, *p .r1) i .r0'
        ${If} $0 == 0
            System::Call 'advapi32::RegCloseKey(p r1)'
        ${EndIf}
        ${If} $0 != 2
            !insertmacro StopWithError "A Daymark registration already exists without its installation folder."
        ${EndIf}
        IfFileExists "$SMPROGRAMS\Daymark.lnk" 0 ready
            !insertmacro StopWithError "A different Daymark shortcut already exists in the Start menu."
    ${EndIf}
    ready:
FunctionEnd

Function .onInit
    !insertmacro SetupMutex
    Call CheckInstall
FunctionEnd

Function un.onInit
    !insertmacro SetupMutex
    !insertmacro VerifyPaths
    !insertmacro VerifyOwner
FunctionEnd

Section "Daymark"
    Call CheckInstall
    SetOutPath "$INSTDIR"
    ClearErrors
    GetTempFileName $PendingApp "$INSTDIR"
    GetTempFileName $PendingUninstaller "$INSTDIR"
    IfErrors stagingFailed
    SetOverwrite on
    File "/oname=$PendingApp" "${PAYLOAD}"
    IfErrors stagingFailed
    WriteUninstaller "$PendingUninstaller"
    IfErrors stagingFailed

    System::Call 'kernel32::MoveFileExW(w "$PendingUninstaller", w "$INSTDIR\Uninstall.exe", i 9) i .r0'
    ${If} $0 == 0
        Goto stagingFailed
    ${EndIf}
    ; Swap a completely written executable into place on the same volume.
    ; If the old host is running, the old executable remains intact.
    replaceApp:
    System::Call 'kernel32::MoveFileExW(w "$PendingApp", w "$INSTDIR\Daymark.exe", i 9) i .r0'
    ${If} $0 == 0
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Daymark could not update its program file. Choose Quit Daymark from the Windows notification area, then click Retry." /SD IDCANCEL IDRETRY replaceApp
        Goto stagingFailed
    ${EndIf}
    ClearErrors
    ${If} $Upgrade == 0
        FileOpen $0 "$INSTDIR\Daymark.install-id" w
        IfErrors registrationFailed
        FileWrite $0 "${APP_ID}"
        FileClose $0
    ${EndIf}
    CreateShortcut "$SMPROGRAMS\Daymark.lnk" "$INSTDIR\Daymark.exe" "" "$INSTDIR\Daymark.exe" 0 SW_SHOWNORMAL "" "Daymark personal finance"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "DaymarkInstallID" "${APP_ID}"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "Daymark"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${VERSION}"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "Daymark"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
    WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" '"$INSTDIR\Daymark.exe",0'
    WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
    WriteRegStr HKCU "${UNINSTALL_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
    WriteRegDWORD HKCU "${UNINSTALL_KEY}" "EstimatedSize" ${PAYLOAD_KB}
    WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
    WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
    IfErrors registrationFailed
    ${If} $Upgrade == 1
        ; The icon paths stay the same on upgrade. Refresh these two shell items.
        ; SHCNE_UPDATEITEM = 0x2000, SHCNF_PATHW = 5.
        System::Call 'shell32::SHChangeNotify(i 0x2000, i 5, w "$INSTDIR\Daymark.exe", p 0)'
        System::Call 'shell32::SHChangeNotify(i 0x2000, i 5, w "$SMPROGRAMS\Daymark.lnk", p 0)'
    ${EndIf}
    Goto done

    stagingFailed:
    Delete "$PendingApp"
    Delete "$PendingUninstaller"
    ${If} $Upgrade == 0
        Delete "$INSTDIR\Daymark.exe"
        Delete "$INSTDIR\Uninstall.exe"
        SetOutPath "$TEMP"
        RMDir "$INSTDIR"
    ${EndIf}
    !insertmacro StopWithError "Setup could not install the program files. Check that Daymark is closed and the installation folder is writable."

    registrationFailed:
    ${If} $Upgrade == 0
        DeleteRegKey HKCU "${UNINSTALL_KEY}"
        Delete "$SMPROGRAMS\Daymark.lnk"
        Delete "$INSTDIR\Daymark.install-id"
        Delete "$INSTDIR\Daymark.exe"
        Delete "$INSTDIR\Uninstall.exe"
        SetOutPath "$TEMP"
        RMDir "$INSTDIR"
    ${EndIf}
    !insertmacro StopWithError "Setup could not finish registering Daymark for this Windows account."
    done:
SectionEnd

Section "Uninstall"
    !insertmacro VerifyPaths
    !insertmacro VerifyOwner
    removeApp:
    ClearErrors
    Delete "$INSTDIR\Daymark.exe"
    ${If} ${Errors}
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Choose Quit Daymark from the Windows notification area, then click Retry to uninstall." /SD IDCANCEL IDRETRY removeApp
        SetErrorLevel 2
        Abort
    ${EndIf}
    Delete "$SMPROGRAMS\Daymark.lnk"
    Delete "$INSTDIR\Uninstall.exe"
    Delete "$INSTDIR\Daymark.install-id"
    DeleteRegKey HKCU "${UNINSTALL_KEY}"
    SetOutPath "$TEMP"
    ; Non-recursive. Daymark's independent profile is outside the app folder.
    RMDir "$INSTDIR"
SectionEnd
