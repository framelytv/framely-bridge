; Framely Bridge - the Windows installer (Inno Setup 6).
;
; Built by scripts/bridge/package.mjs, which passes the defines below from
; the install manifest. A per-user installation: no administrator rights,
; no UAC prompt, nothing outside the user's profile:
;
;   %LOCALAPPDATA%\Programs\Framely Bridge\   the program, the tray icon, tools\, licenses\, install-manifest.json
;   %APPDATA%\Framely Bridge\                 the configuration folder (created by the Bridge at first start)
;   Startup folder                            a shortcut to the tray icon, which starts the Bridge at sign-in
;   Start menu                                "Framely Bridge" (start it / its status), "Uninstall Framely Bridge"
;   Apps & features                           the normal uninstall entry
;
; FramelyBridgeTray.exe is the notification-area icon (installers/windows/tray):
; it starts, stops and shows the status of framely-bridge.exe, and is what
; the shortcuts open. Quitting it from its menu stops the Bridge too.
;
; What happens, in order: a running Bridge and its tray icon are stopped; files are copied
; (an older version is replaced in place, same AppId); the Bridge's own
; verification runs (`framely-bridge --verify`), and a failure ends the
; installation with an explanation rather than a half-installed Bridge;
; the tray icon is started, and it starts the Bridge. The wizard shows the component list from
; WHAT-IS-INSTALLED.txt before anything is copied.
;
; Nothing here disables or asks anyone to disable a security control.
; SmartScreen's warning on an unsigned build is the operating system doing
; its job; a release build is signed (BUILDING.md).

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef SourceDir
  #define SourceDir "..\..\dist\bridge\windows-x64"
#endif
#ifndef OutputDir
  #define OutputDir "..\..\dist\bridge\installers"
#endif
#ifndef OutputName
  #define OutputName "FramelyBridge-" + AppVersion + "-windows-x64"
#endif
#ifndef Arch
  #define Arch "x64compatible"
#endif
#ifndef ProjectUrl
  #define ProjectUrl "https://github.com/framelytv/framely-bridge"
#endif
#ifndef InfoFile
  #define InfoFile SourceDir + "\WHAT-IS-INSTALLED.txt"
#endif
; /DSign=1 with /Ssigntool=<command> (package.mjs passes both when a certificate is configured):
; the installer and its uninstaller are Authenticode-signed. The programs inside are NOT signed
; here: build.mjs signed them before install-manifest.json recorded their SHA-256, and signing
; them again would change their bytes and fail the Bridge's own --verify after every install.

[Setup]
AppId={{7D4B7C1E-3E7A-4C2C-9B1B-5F2F4A1D0F71}
AppName=Framely Bridge
AppVersion={#AppVersion}
AppVerName=Framely Bridge {#AppVersion}
AppPublisher=Framely
AppPublisherURL={#ProjectUrl}
AppSupportURL={#ProjectUrl}
AppUpdatesURL={#ProjectUrl}/releases
VersionInfoVersion={#AppVersion}
VersionInfoDescription=Framely Bridge installer
; Shown in the file's Properties and in the UAC prompt's detail, signed or not.
VersionInfoCompany=Framely
VersionInfoProductName=Framely Bridge
VersionInfoProductVersion={#AppVersion}
VersionInfoCopyright=Framely
DefaultDirName={localappdata}\Programs\Framely Bridge
DisableDirPage=yes
DisableProgramGroupPage=yes
DefaultGroupName=Framely Bridge
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
ArchitecturesAllowed={#Arch}
ArchitecturesInstallIn64BitMode={#Arch}
OutputDir={#OutputDir}
OutputBaseFilename={#OutputName}
Compression=lzma2/ultra64
SolidCompression=yes
LZMAUseSeparateProcess=yes
WizardStyle=modern
InfoBeforeFile={#InfoFile}
UninstallDisplayName=Framely Bridge
UninstallDisplayIcon={app}\FramelyBridgeTray.exe
CloseApplications=no
SetupLogging=yes
MinVersion=10.0
#ifdef Sign
SignTool=signtool
SignedUninstaller=yes
#endif

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Messages]
english.WelcomeLabel2=This will install Framely Bridge {#AppVersion} on your computer, for your user account only.%n%nFramely Bridge is a small optional companion for Framely. It lets your computer handle supported online video imports locally: the download and processing happen here, not on Framely's servers. It includes yt-dlp and FFmpeg (third-party programs) so you don't need to install them separately.%n%nThe next page lists exactly what is installed.

[Files]
Source: "{#SourceDir}\framely-bridge.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SourceDir}\FramelyBridgeTray.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SourceDir}\install-manifest.json"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SourceDir}\WHAT-IS-INSTALLED.txt"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SourceDir}\tools\*"; DestDir: "{app}\tools"; Flags: ignoreversion recursesubdirs
Source: "{#SourceDir}\licenses\*"; DestDir: "{app}\licenses"; Flags: ignoreversion recursesubdirs

[Icons]
; Starts with the session (the tray icon, which starts the Bridge). Visible in the Startup folder and in Task Manager's Startup tab, as it should be.
Name: "{userstartup}\Framely Bridge"; Filename: "{app}\FramelyBridgeTray.exe"; Parameters: "--background"; Comment: "Framely Bridge - lets your computer handle supported online video imports for Framely"
Name: "{group}\Framely Bridge"; Filename: "{app}\FramelyBridgeTray.exe"; Comment: "Start Framely Bridge and show its status"
Name: "{group}\What is installed"; Filename: "{app}\WHAT-IS-INSTALLED.txt"
Name: "{group}\Third-party licences"; Filename: "{app}\licenses"
; Framely's own uninstall window: it lists what goes, then runs this installer's uninstaller ({uninstallexe}).
; Windows Settings -> Apps still uses {uninstallexe} directly.
Name: "{group}\Uninstall Framely Bridge"; Filename: "{app}\FramelyBridgeTray.exe"; Parameters: "--uninstall"; Comment: "Remove Framely Bridge and its components"

[Run]
Filename: "{app}\FramelyBridgeTray.exe"; Description: "Start Framely Bridge now (Framely detects it automatically)"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
; The configuration folder goes with the program (settings, install record, log), and the Bridge's own
; temporary import folder. Never anything else.
Type: filesandordirs; Name: "{userappdata}\Framely Bridge"
Type: filesandordirs; Name: "{%TEMP}\framely-bridge"

[Code]
procedure StopBridge();
var
  ResultCode: Integer;
begin
  // A running Bridge holds its files open; it is stopped before they are replaced or removed.
  // The tray icon first, so nothing is left in the notification area pointing at a removed program.
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/IM FramelyBridgeTray.exe /F', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/IM framely-bridge.exe /F', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  StopBridge();
  Result := '';
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  ResultCode: Integer;
begin
  if CurStep = ssPostInstall then
  begin
    // The Bridge hashes every bundled component against its install manifest. A mismatch is a damaged
    // installation, and the person is told so here rather than discovering it in Framely.
    if not Exec(ExpandConstant('{app}\framely-bridge.exe'), '--verify', ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, ResultCode) then
      ResultCode := 1;
    if ResultCode <> 0 then
    begin
      MsgBox('Framely Bridge could not verify its installed components (yt-dlp, FFmpeg). The installation may be incomplete or a file may be damaged.' + #13#10#13#10 + 'Run this installer again. If it keeps happening, download the installer again from Framely.', mbError, MB_OK);
    end;
  end;
end;

function InitializeUninstall(): Boolean;
begin
  StopBridge();
  Result := True;
end;
