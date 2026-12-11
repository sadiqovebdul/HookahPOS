; HookahPOS installer script (Inno Setup 6.3 or newer).
; This file MUST stay UTF-8 *with BOM* - it contains Cyrillic text and a Cyrillic file name.
; The version is passed by the build: ISCC /DAppVersion=1.10.1 installer\HookahPOS.iss

#if Ver < 0x06030000
  #error Inno Setup 6.3 or newer is required.
#endif

#ifndef AppVersion
  #define AppVersion "1.10.1"
#endif
#define AppName "HookahPOS"
#define AppPublisher "Abo Team MMC"
#define AppExeName "HookahPOS.exe"

[Setup]
AppId={{B4D20A4C-9F75-4C18-9A35-8A8B8A120120}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppPublisher}
VersionInfoVersion={#AppVersion}.0
VersionInfoCompany={#AppPublisher}
VersionInfoDescription={#AppName} setup
VersionInfoProductName={#AppName}
DefaultDirName={autopf}\HookahPOS
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
OutputDir=..\dist
OutputBaseFilename=HookahPOS_Setup_{#AppVersion}_x64
SetupIconFile=..\web\HookahPOS_Icon.ico
UninstallDisplayIcon={app}\HookahPOS_Icon.ico
MinVersion=10.0
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
PrivilegesRequired=lowest
WizardStyle=modern
Compression=lzma2/ultra64
SolidCompression=yes
Uninstallable=yes
; HookahPOS.exe has no window of its own (it is a background web server), so it is
; stopped explicitly in [Code] instead of relying on the Restart Manager.
CloseApplications=no
RestartApplications=no

[Languages]
Name: "russian"; MessagesFile: "compiler:Languages\Russian.isl"

[Tasks]
Name: "desktopicon"; Description: "Создать ярлык на рабочем столе"; GroupDescription: "Дополнительные ярлыки:"; Flags: unchecked
Name: "startup"; Description: "Запускать HookahPOS при входе в Windows"; GroupDescription: "Дополнительные параметры:"; Flags: unchecked

[Files]
Source: "..\dist\HookahPOS.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\web\HookahPOS_Icon.ico"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\web\Товары_шаблон.csv"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\README_RU.md"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\HookahPOS"; Filename: "{app}\{#AppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\HookahPOS_Icon.ico"
Name: "{autodesktop}\HookahPOS"; Filename: "{app}\{#AppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\HookahPOS_Icon.ico"; Tasks: desktopicon
Name: "{userstartup}\HookahPOS"; Filename: "{app}\{#AppExeName}"; WorkingDir: "{app}"; IconFilename: "{app}\HookahPOS_Icon.ico"; Tasks: startup

[Registry]
; hookahpos://start lets an open window (or the "program is not running" page) start the program again.
Root: HKCU; Subkey: "Software\Classes\hookahpos"; ValueType: string; ValueName: ""; ValueData: "URL:HookahPOS"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\hookahpos"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKCU; Subkey: "Software\Classes\hookahpos\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\{#AppExeName}"" --restarted"

[Run]
; --restarted: if an old window is still open it reloads itself onto the new version, so no second window is opened.
Filename: "{app}\{#AppExeName}"; Parameters: "{code:RestartArg}"; Description: "Запустить HookahPOS"; Flags: postinstall nowait skipifsilent
; An update started from inside HookahPOS runs the installer silently with /RESTARTAPP=1 and must start the new version.
Filename: "{app}\{#AppExeName}"; Parameters: "{code:RestartArg}"; Flags: nowait runasoriginaluser; Check: ShouldRestartApp

[Code]
var
  WasRunning: Boolean;

function ShouldRestartApp(): Boolean;
begin
  Result := ExpandConstant('{param:RESTARTAPP|0}') = '1';
end;

function RestartArg(Param: String): String;
begin
  if WasRunning or ShouldRestartApp() then Result := '--restarted' else Result := '';
end;

// Stop a running HookahPOS.exe (background server) so files can be replaced or removed.
procedure StopHookahPOS();
var
  ResultCode: Integer;
begin
  if Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /IM {#AppExeName}', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) and (ResultCode = 0) then
    WasRunning := True;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  StopHookahPOS();
  Sleep(800);
  Result := '';
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usUninstall then
    StopHookahPOS()
  else if CurUninstallStep = usPostUninstall then
  begin
    // Deliberately preserve %APPDATA%\HookahPOS: the SQLite database and backups belong to the user.
    if not UninstallSilent then
      SuppressibleMsgBox('Программа удалена. База данных и резервные копии сохранены в папке:'#13#10 +
        ExpandConstant('{userappdata}\HookahPOS'), mbInformation, MB_OK, IDOK);
  end;
end;
