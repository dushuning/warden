; Warden 的 Windows 安装程序（Inno Setup 6）。由 scripts/package-app-windows.mjs 调用，不单独运行：
;   ISCC /DAppVersion=1.0.0 /DSourceDir=<Warden 目录> /DOutputDir=<dist> /DOutputName=<文件名>
;        /DSetupIcon=<安装程序图标> /DWebView2Bootstrapper=<微软的 WebView2 引导安装程序> warden.iss
; 装到当前用户自己的目录，不需要管理员权限；连接和令牌在 %USERPROFILE%\.warden，安装和卸载都不碰它。
; 用户机器上可能还装着已删除的 NSH 版界面，下面凡是提到 WardenHost.exe、nsh 目录的，都是为了从它原地升级，不能删。

#ifndef AppVersion
  #error 需要 /DAppVersion
#endif
#ifndef SourceDir
  #error 需要 /DSourceDir
#endif
#ifndef SetupIcon
  #error 需要 /DSetupIcon
#endif
#ifndef WebView2Bootstrapper
  #error 需要 /DWebView2Bootstrapper
#endif

[Setup]
ShowLanguageDialog=no
; 升级时靠这个标识认出旧版本，定下来之后不能改。NSH 版和新界面用同一个：新版安装程序原地替换旧版。
AppId={{6F4C0B6E-3B0E-4E0C-9C55-7B1E6A2D9C41}
AppName=Warden
AppVersion={#AppVersion}
AppVerName=Warden {#AppVersion}
AppPublisher=Warden
DefaultDirName={autopf}\Warden
DefaultGroupName=Warden
DisableProgramGroupPage=yes
; 只为当前用户安装：网关和保险箱本来就是每个用户一份
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
; Windows 10 1809：沿用一直以来的最低要求，WebView2 运行库也支持
MinVersion=10.0.17763
OutputDir={#OutputDir}
OutputBaseFilename={#OutputName}
SetupIconFile={#SetupIcon}
UninstallDisplayIcon={app}\Warden.exe
UninstallDisplayName=Warden
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
; 旧版本还开着时由 [Code] 里的 PrepareToInstall 先结束它；万一没结束掉，再由安装程序提示关闭，否则文件被占用换不掉
CloseApplications=yes
RestartApplications=no

[Languages]
; 按系统的显示语言自动选：中文系统用中文，其余用英文（排在第一个的是找不到匹配时的后备）。
; 不弹语言选择框：安装程序只有几步，多问一句没有必要。
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "chinesesimplified"; MessagesFile: "ChineseSimplified.isl"

[CustomMessages]
english.WebView2Installing=Installing the Microsoft Edge WebView2 Runtime (needs an internet connection)…
english.WebView2Failed=The Warden interface needs the Microsoft Edge WebView2 Runtime. This computer does not have it, and installing it automatically did not work (most likely there is no internet connection).%n%nWarden itself is installed. Connect to the internet and run this installer again, or download and install the "WebView2 Runtime (Evergreen)" from the Microsoft website, then open Warden from the Start menu.
chinesesimplified.WebView2Installing=正在安装 Microsoft Edge WebView2 运行库（需要联网）…
chinesesimplified.WebView2Failed=Warden 的界面需要 Microsoft Edge WebView2 运行库，但这台电脑上没有，自动安装也没有成功（多半是没有联网）。%n%nWarden 已经装好。请联网后重新运行本安装程序，或从微软官网下载安装「WebView2 运行库（常青版）」，然后从开始菜单打开 Warden。

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[InstallDelete]
; 从 NSH 版升级：现在只有 Warden.exe 和 warden-gateway.exe 两个程序，旧的界面宿主和 NSH 资源不再需要。
; 留着的话用户可能误点 WardenHost.exe，而且它会连到新版的网关上。
Type: files; Name: "{app}\WardenHost.exe"
Type: filesandordirs; Name: "{app}\nsh"
; 许可证清单随依赖变化，整目录换新，不留旧版依赖的条目。
Type: filesandordirs; Name: "{app}\licenses"

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
; 只在这台电脑没有 WebView2 运行库时才解出来运行，用完即删。
Source: "{#WebView2Bootstrapper}"; DestDir: "{tmp}"; DestName: "MicrosoftEdgeWebview2Setup.exe"; Flags: deleteafterinstall; Check: WebView2Missing

[Icons]
; 快捷方式指向 Warden.exe（界面程序；NSH 版时它是启动器，同名，所以旧快捷方式升级后照样能用）。
Name: "{autoprograms}\Warden"; Filename: "{app}\Warden.exe"
Name: "{autodesktop}\Warden"; Filename: "{app}\Warden.exe"; Tasks: desktopicon

[Run]
; 没有 WebView2 运行库时先装它（静默安装也装）：不提权时微软的引导程序为当前用户安装，不需要管理员权限。
Filename: "{tmp}\MicrosoftEdgeWebview2Setup.exe"; Parameters: "/silent /install"; StatusMsg: "{cm:WebView2Installing}"; Flags: waituntilterminated; Check: WebView2Missing; AfterInstall: ReportWebView2
; 装完直接打开，不再让用户勾选：覆盖安装时旧版本是被安装程序关掉的，理应替用户重新打开。
; 静默安装（脚本、测试）不打开；运行库没装上时也不打开，否则只会弹一个看不懂的错误。
Filename: "{app}\Warden.exe"; Flags: nowait skipifsilent; Check: not WebView2Missing
; 应用内升级是静默运行安装程序的（只有进度条），但装完必须把 Warden 重新打开：升级是用户在界面上点的。
; 所以另给一个 /RELAUNCH 参数，只有带着它的静默安装才打开；脚本和测试不带，行为不变。
Filename: "{app}\Warden.exe"; Flags: nowait; Check: RelaunchAfterSilentInstall

[UninstallRun]
; 卸载时 Warden 还开着会删不掉文件。网关在 Warden.exe 进程里；另两项是为了从 NSH 版升级后、旧程序还在跑的情况。
; 点窗口的 × 只是缩到托盘，所以不能靠“请先关闭窗口”，按程序名结束。
Filename: "{sys}\taskkill.exe"; Parameters: "/F /IM Warden.exe"; Flags: runhidden; RunOnceId: "StopWarden"
Filename: "{sys}\taskkill.exe"; Parameters: "/F /IM WardenHost.exe"; Flags: runhidden; RunOnceId: "StopWardenHost"
Filename: "{sys}\taskkill.exe"; Parameters: "/F /IM warden-gateway.exe"; Flags: runhidden; RunOnceId: "StopWardenGateway"

[Code]
const
  // 进程结束后系统还要一点时间才放开文件
  StopWaitMs = 1000;
  // 微软文档给的 WebView2 运行库检测位置：整机安装登记在 32 位视图的 HKLM，按用户安装登记在 HKCU
  WebView2ClientKey = 'Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';
  WebView2VersionValue = 'pv';
  // 运行库被卸载后这个值可能留成全零
  WebView2NoVersion = '0.0.0.0';

procedure StopProcess(const Image: String);
var
  ResultCode: Integer;
begin
  // 没在运行时 taskkill 返回非零，属于正常情况，不用处理
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /IM ' + Image, '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;

// 覆盖安装时 Warden 往往还开着（点 × 只是缩到托盘；NSH 版的网关没有窗口），
// 安装程序自带的“关闭应用程序”关不掉它们，所以和卸载一样按程序名结束。
// Warden.exe 是界面程序（网关在它的进程里），也是 NSH 版的启动器；WardenHost.exe 和 warden-gateway.exe
// 是 NSH 版的界面宿主和网关，从 NSH 版升级时要先关掉。保险箱里的数据每次修改都已落盘，不会丢。
function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  StopProcess('Warden.exe');
  StopProcess('WardenHost.exe');
  StopProcess('warden-gateway.exe');
  Sleep(StopWaitMs);
  Result := '';
end;

function WebView2Registered(const RootKey: Integer; const SubKey: String): Boolean;
var
  Version: String;
begin
  Result := RegQueryStringValue(RootKey, SubKey, WebView2VersionValue, Version)
    and (Version <> '') and (Version <> WebView2NoVersion);
end;

function WebView2Missing: Boolean;
begin
  Result := not (WebView2Registered(HKLM32, 'SOFTWARE\' + WebView2ClientKey)
    or WebView2Registered(HKCU, 'Software\' + WebView2ClientKey));
end;

// 带 /RELAUNCH 的静默安装：应用内升级。非静默安装由上一条 [Run] 负责打开，这里不重复。
function RelaunchAfterSilentInstall: Boolean;
var
  Index: Integer;
begin
  Result := False;
  if not WizardSilent then
    Exit;
  if WebView2Missing then
    Exit;
  for Index := 1 to ParamCount do
    if CompareText(ParamStr(Index), '/RELAUNCH') = 0 then
      Result := True;
end;

// 引导程序跑完再查一次：没装上（没联网、被策略拦截）要明确告诉用户，而不是留一个打不开的 Warden。
procedure ReportWebView2;
begin
  if WebView2Missing then
    SuppressibleMsgBox(CustomMessage('WebView2Failed'), mbError, MB_OK, IDOK);
end;
