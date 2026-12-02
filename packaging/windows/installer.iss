; Inno Setup script. Build with:
;   ISCC.exe /DMyAppVersion=1.2.3 packaging\windows\installer.iss
; Expects the bundle at dist\win32-x64\BiliAutoTrans (npm run build:bundle on Windows).
#ifndef MyAppVersion
  #define MyAppVersion "0.0.0"
#endif
#ifndef SourceDir
  #define SourceDir "..\..\dist\win32-x64\BiliAutoTrans"
#endif

[Setup]
AppId={{2ED300F0-EE69-46B6-8132-C3F891AC9BBC}
AppName=Bili AutoTrans
AppVersion={#MyAppVersion}
; Per-user install: no administrator rights needed; {autopf} resolves to %LOCALAPPDATA%\Programs.
PrivilegesRequired=lowest
DefaultDirName={autopf}\BiliAutoTrans
DisableProgramGroupPage=yes
OutputDir=..\..\dist\release
OutputBaseFilename=BiliAutoTrans-{#MyAppVersion}-win-x64-setup
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
Compression=lzma2
SolidCompression=yes
UninstallDisplayName=Bili AutoTrans

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; Flags: unchecked

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

; Upgrading v0.1.0 (published as "PipePipe BiliWeb Player"): same AppId, so it installs over the old
; folder; remove the old shortcuts and launcher it left behind.
[InstallDelete]
Type: files; Name: "{autoprograms}\PipePipe BiliWeb Player.lnk"
Type: files; Name: "{autodesktop}\PipePipe BiliWeb Player.lnk"
Type: files; Name: "{app}\PipePipeBiliWeb.cmd"

; The launcher runs in a console window; closing it stops the local server.
[Icons]
Name: "{autoprograms}\Bili AutoTrans"; Filename: "{app}\BiliAutoTrans.cmd"; WorkingDir: "{app}"
Name: "{autoprograms}\Bili AutoTrans (Server Mode)"; Filename: "{app}\BiliAutoTrans-Server.cmd"; WorkingDir: "{app}"
Name: "{app}\Bili AutoTrans (Server Mode)"; Filename: "{app}\BiliAutoTrans-Server.cmd"; WorkingDir: "{app}"
Name: "{autodesktop}\Bili AutoTrans"; Filename: "{app}\BiliAutoTrans.cmd"; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
Filename: "{app}\BiliAutoTrans.cmd"; Description: "Launch Bili AutoTrans"; Flags: postinstall nowait skipifsilent shellexec
