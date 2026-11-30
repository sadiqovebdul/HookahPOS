; HookahPOS installer script (Inno Setup 6.3 or newer).
; This file MUST stay UTF-8 *with BOM* - it contains Cyrillic text and a Cyrillic file name.
; The version is passed by the build: ISCC /DAppVersion=1.4.0 installer\HookahPOS.iss

#if Ver < 0x06030000
  #error Inno Setup 6.3 or newer is required.
#endif

#ifndef AppVersion
  #define AppVersion "1.4.0"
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

[Run]
Filename: "{app}\{#AppExeName}"; Description: "Запустить HookahPOS"; Flags: postinstall nowait skipifsilent
; An update started from inside HookahPOS runs the installer silently with /RESTARTAPP=1 and must start the new version.
Filename: "{app}\{#AppExeName}"; Flags: nowait runasoriginaluser; Check: ShouldRestartApp

[Code]
function ShouldRestartApp(): Boolean;
begin
  Result := ExpandConstant('{param:RESTARTAPP|0}') = '1';
end;

// Stop a running HookahPOS.exe (background server) so files can be replaced or removed.
procedure StopHookahPOS();
var
  ResultCode: Integer;
begin
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /IM {#AppExeName}', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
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
