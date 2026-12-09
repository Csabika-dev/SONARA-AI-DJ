; Inno Setup 6 script for SONARA-Setup.exe. Built by scripts/build-windows.mjs --setup, which passes:
;   /DAppVersion=x.y.z  /DSourceDir=<dist/windows/SONARA>  /DOutputDir=<dist/windows>
;
; Installs per user into %LOCALAPPDATA%\Programs\SONARA without admin rights, so SONARA's own updater
; (server/updater.js) can replace its files later. Start menu shortcut, optional desktop shortcut, uninstaller.
; The uninstaller removes the program files (also ones a later update added) and asks before deleting data\.

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef SourceDir
  #define SourceDir "..\..\dist\windows\SONARA"
#endif
#ifndef OutputDir
  #define OutputDir "..\..\dist\windows"
#endif

[Setup]
AppId={{E988DC5F-B7D5-4FC8-A93F-63315F0E4B8D}
AppName=SONARA
AppVersion={#AppVersion}
AppVerName=SONARA {#AppVersion}
AppPublisher=SONARA contributors
AppPublisherURL=https://github.com/Csabika-dev/SONARA-AI-DJ
AppSupportURL=https://github.com/Csabika-dev/SONARA-AI-DJ/issues
AppUpdatesURL=https://github.com/Csabika-dev/SONARA-AI-DJ/releases/latest
VersionInfoVersion={#AppVersion}
DefaultDirName={localappdata}\Programs\SONARA
DisableDirPage=yes
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
LicenseFile={#SourceDir}\LICENSE
SetupIconFile={#SourceDir}\sonara.ico
UninstallDisplayIcon={app}\sonara.ico
UninstallDisplayName=SONARA
OutputDir={#OutputDir}
OutputBaseFilename=SONARA-Setup
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[InstallDelete]
; A new version brings its own Node.js: drop the old one so no stale files mix in.
Type: filesandordirs; Name: "{app}\node"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\SONARA"; Filename: "{app}\Start SONARA.cmd"; WorkingDir: "{app}"; IconFilename: "{app}\sonara.ico"; Comment: "Start SONARA and open it in your browser"
Name: "{autodesktop}\SONARA"; Filename: "{app}\Start SONARA.cmd"; WorkingDir: "{app}"; IconFilename: "{app}\sonara.ico"; Tasks: desktopicon

[Run]
Filename: "{app}\Start SONARA.cmd"; WorkingDir: "{app}"; Description: "Start SONARA now"; Flags: postinstall nowait skipifsilent shellexec

[UninstallDelete]
; Program files only, including ones SONARA's updater added after the install (it copies the release source over the
; folder and may run npm install). data\ is never listed here: the code below asks about it.
Type: filesandordirs; Name: "{app}\node"
Type: filesandordirs; Name: "{app}\node_modules"
Type: filesandordirs; Name: "{app}\server"
Type: filesandordirs; Name: "{app}\web"
Type: filesandordirs; Name: "{app}\src"
Type: filesandordirs; Name: "{app}\extension"
Type: filesandordirs; Name: "{app}\extension-ytm"
Type: filesandordirs; Name: "{app}\mobile"
Type: filesandordirs; Name: "{app}\test"
Type: filesandordirs; Name: "{app}\docs"
Type: filesandordirs; Name: "{app}\site"
Type: filesandordirs; Name: "{app}\scripts"
Type: filesandordirs; Name: "{app}\.github"
Type: files; Name: "{app}\package.json"
Type: files; Name: "{app}\package-lock.json"
Type: files; Name: "{app}\LICENSE"
Type: files; Name: "{app}\README.md"
Type: files; Name: "{app}\.gitignore"
Type: files; Name: "{app}\start-sonara.cmd"
Type: files; Name: "{app}\Start SONARA.cmd"
Type: files; Name: "{app}\sonara.ico"
Type: files; Name: "{app}\sonara-portable.json"

[Code]
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  DataDir: String;
begin
  if CurUninstallStep = usPostUninstall then
  begin
    DataDir := ExpandConstant('{app}\data');
    // A silent uninstall never deletes data; an interactive one asks, with "No" as the default.
    if DirExists(DataDir) and not UninstallSilent then
    begin
      if MsgBox('Also delete your SONARA data?' + #13#10 + #13#10 +
                'The data folder holds your settings, paired phones, taste profile, track analysis and remixes:' + #13#10 +
                DataDir + #13#10 + #13#10 +
                'Choose No to keep it: installing SONARA again picks it up.',
                mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES then
        DelTree(DataDir, True, True, True);
    end;
    RemoveDir(ExpandConstant('{app}'));
  end;
end;
