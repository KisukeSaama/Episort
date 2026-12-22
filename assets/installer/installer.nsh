; Episort one-click installer additions (electron-builder nsis.include). Saved as UTF-8 with BOM for NSIS.
;
; The one-click installer shows one small progress window (electron-builder's SpiderBanner). It can carry an icon
; (nsis.installerHeaderIcon) and one line of text, nothing else. This file replaces that line with a plain one in the
; installer's language (English or French, from the Windows display language): "Installing Episort…" for a first
; install, "Updating Episort…" when an update relaunches through it.

!macro customHeader
  LangString episortInstalling ${LANG_ENGLISH} "Installing Episort…"
  LangString episortInstalling ${LANG_FRENCH} "Installation d’Episort…"
  LangString episortUpdating ${LANG_ENGLISH} "Updating Episort…"
  LangString episortUpdating ${LANG_FRENCH} "Mise à jour d’Episort…"
!macroend

; electron-builder runs this right after it shows the progress window. The default check (find a running Episort,
; close it) runs unchanged after the text is set. Defining this macro makes electron-builder skip the two lines below,
; which its default check needs.
!include "getProcessInfo.nsh"
Var pid

!macro customCheckAppRunning
  !ifndef BUILD_UNINSTALLER
    ${IfNot} ${Silent}
      Push $0
      FindWindow $0 "#32770" "" $hwndparent
      FindWindow $0 "#32770" "" $hwndparent $0
      GetDlgItem $0 $0 1000
      ${If} ${isUpdated}
        SendMessage $0 ${WM_SETTEXT} 0 "STR:$(episortUpdating)"
      ${Else}
        SendMessage $0 ${WM_SETTEXT} 0 "STR:$(episortInstalling)"
      ${EndIf}
      Pop $0
    ${EndIf}
  !endif
  !insertmacro IS_POWERSHELL_AVAILABLE
  !insertmacro _CHECK_APP_RUNNING
!macroend
