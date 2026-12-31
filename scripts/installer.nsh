; Tablatures : StemCut est proposé dans « Ouvrir avec », et ne devient l'app par
; défaut que si aucune autre n'ouvre déjà ce type de fichier.
; (« fileAssociations » d'electron-builder remplacerait l'app par défaut.)

!macro stemcutAddTab EXT
  WriteRegNone SHELL_CONTEXT "Software\Classes\.${EXT}\OpenWithProgids" "StemCut.Tab"
  ReadRegStr $R0 HKCR ".${EXT}" ""
  ${If} $R0 == ""
    WriteRegStr SHELL_CONTEXT "Software\Classes\.${EXT}" "" "StemCut.Tab"
  ${EndIf}
!macroend

!macro stemcutRemoveTab EXT
  DeleteRegValue SHELL_CONTEXT "Software\Classes\.${EXT}\OpenWithProgids" "StemCut.Tab"
  ReadRegStr $R0 SHELL_CONTEXT "Software\Classes\.${EXT}" ""
  ${If} $R0 == "StemCut.Tab"
    DeleteRegValue SHELL_CONTEXT "Software\Classes\.${EXT}" ""
  ${EndIf}
!macroend

!macro stemcutEachTab MACRO
  !insertmacro ${MACRO} "gp"
  !insertmacro ${MACRO} "gp3"
  !insertmacro ${MACRO} "gp4"
  !insertmacro ${MACRO} "gp5"
  !insertmacro ${MACRO} "gpx"
  !insertmacro ${MACRO} "musicxml"
  !insertmacro ${MACRO} "mxl"
!macroend

!macro customInstall
  WriteRegStr SHELL_CONTEXT "Software\Classes\StemCut.Tab" "" "Tablature"
  WriteRegStr SHELL_CONTEXT "Software\Classes\StemCut.Tab\DefaultIcon" "" "$INSTDIR\${APP_EXECUTABLE_FILENAME},0"
  WriteRegStr SHELL_CONTEXT "Software\Classes\StemCut.Tab\shell\open\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "%1"'
  !insertmacro stemcutEachTab stemcutAddTab
  System::Call "shell32::SHChangeNotify(i,i,i,i) (0x08000000, 0x1000, 0, 0)"
!macroend

!macro customUnInstall
  !insertmacro stemcutEachTab stemcutRemoveTab
  DeleteRegKey SHELL_CONTEXT "Software\Classes\StemCut.Tab"
  System::Call "shell32::SHChangeNotify(i,i,i,i) (0x08000000, 0x1000, 0, 0)"
!macroend
