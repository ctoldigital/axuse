# axuse Windows desktop driver.
# Lineage: ZCode's Computer Use Helper â€” a separate native-privileged process
# that owns input/screen grants while the agent-side stays credential-free.
# Here: a resident PowerShell process with a line-delimited JSON protocol.
# Input uses SendInput (trusted OS input events); screenshots are physical-pixel
# JPEG via GDI+ (DPI-aware). 64-bit PowerShell required (INPUT union layout).
#
# Structure layer (ax_snapshot/ax_read/ax_click/ax_set): the managed UIA
# client (System.Windows.Automation) walks the tree with a CacheRequest â€”
# FindAll batches every cached property into one cross-process call per node
# (the same batching agent-desktop measured at ~2.7x live reads on MSAA-
# bridged trees, their probe A24-17). HWND-based elements (Win32/WinForms)
# arrive from the managed client as generic Pane with no patterns, so they
# are enriched through MSAA over IDispatch: accRole for the real role,
# accDefaultAction for affordance, accDoDefaultAction to act (verified live;
# the IAccessible vtable path returns ERROR_INVALID_STUB_DATA from PowerShell
# and is deliberately not used). Value setting falls back to WM_SETTEXT for
# EDIT-class controls where put_accValue no-ops.
#
# One op per line in, one JSON object per line out. Ops:
#   screen_info | screenshot | move | click | down | up | wheel |
#   key_down | key_up | key_tap | key_text | windows | activate |
#   ax_snapshot | ax_read | ax_click | ax_set | ax_action
#
# ax_* error codes: no_process | unresponsive | stale_path | not_writable |
# uia_failed (mapped to typed AxErrors in src/desktop/index.js).

$ErrorActionPreference = 'Stop'
try {
  [Console]::InputEncoding = [System.Text.Encoding]::UTF8
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}

if (-not [Environment]::Is64BitProcess) {
  [Console]::Out.WriteLine(('{"ok":false,"error":"64-bit PowerShell required"}' | ConvertTo-Json -Compress))
  exit 1
}
Add-Type -AssemblyName System.Drawing

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public class AxWin {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeoutW(IntPtr hWnd, uint msg, UIntPtr wParam, string lParam, uint flags, uint timeout, out UIntPtr result);
  [DllImport("user32.dll", CharSet=CharSet.Unicode, EntryPoint="SendMessageW")] public static extern IntPtr SetWindowText(IntPtr hWnd, int msg, IntPtr wParam, string lParam);
  [DllImport("user32.dll", CharSet=CharSet.Unicode, EntryPoint="SendMessageW")] public static extern IntPtr GetWindowText2(IntPtr hWnd, int msg, IntPtr wParam, StringBuilder lParam);
  [DllImport("oleacc.dll")] public static extern int AccessibleObjectFromWindow(IntPtr hwnd, uint id, ref Guid iid, [Out, MarshalAs(UnmanagedType.IUnknown)] out object ppv);
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);

  public const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
  public const uint MOUSEEVENTF_LEFTDOWN = 0x0002, MOUSEEVENTF_LEFTUP = 0x0004;
  public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008, MOUSEEVENTF_RIGHTUP = 0x0010;
  public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020, MOUSEEVENTF_MIDDLEUP = 0x0040;
  public const uint MOUSEEVENTF_WHEEL = 0x0800, MOUSEEVENTF_HWHEEL = 0x1000;
  public const uint KEYEVENTF_KEYUP = 0x0002, KEYEVENTF_UNICODE = 0x0004;

  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)]
  public struct INPUT { [FieldOffset(0)] public uint type; [FieldOffset(8)] public MOUSEINPUT mi; [FieldOffset(8)] public KEYBDINPUT ki; }

  public static void Send(int type, MOUSEINPUT mi) {
    INPUT[] inp = new INPUT[1];
    inp[0].type = (uint)type; inp[0].mi = mi;
    SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
  }
  public static void SendKey(KEYBDINPUT ki) {
    INPUT[] inp = new INPUT[1];
    inp[0].type = INPUT_KEYBOARD; inp[0].ki = ki;
    SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
  }
  public static void Button(uint down, uint up) {
    MOUSEINPUT m = new MOUSEINPUT();
    m.dwFlags = down; Send((int)INPUT_MOUSE, m);
    m.dwFlags = up;   Send((int)INPUT_MOUSE, m);
  }
  public static void PressPair(uint down, uint up, int intervalMs) {
    MOUSEINPUT m = new MOUSEINPUT();
    m.dwFlags = down; Send((int)INPUT_MOUSE, m);
    if (intervalMs > 0) System.Threading.Thread.Sleep(intervalMs);
    m.dwFlags = up;   Send((int)INPUT_MOUSE, m);
  }
  public static void ClickButton(string button, bool dbl, int intervalMs) {
    uint down, up;
    switch (button) {
      case "right":  down = MOUSEEVENTF_RIGHTDOWN;  up = MOUSEEVENTF_RIGHTUP;  break;
      case "middle": down = MOUSEEVENTF_MIDDLEDOWN; up = MOUSEEVENTF_MIDDLEUP; break;
      default:       down = MOUSEEVENTF_LEFTDOWN;   up = MOUSEEVENTF_LEFTUP;   break;
    }
    PressPair(down, up, intervalMs);
    if (dbl) { System.Threading.Thread.Sleep(Math.Max(30, intervalMs)); PressPair(down, up, intervalMs); }
  }
  public static void Wheel(int dx, int dy) {
    if (dy != 0) {
      MOUSEINPUT m = new MOUSEINPUT();
      m.dwFlags = MOUSEEVENTF_WHEEL;
      unchecked { m.mouseData = (uint)dy; }
      Send((int)INPUT_MOUSE, m);
    }
    if (dx != 0) {
      MOUSEINPUT m = new MOUSEINPUT();
      m.dwFlags = MOUSEEVENTF_HWHEEL;
      unchecked { m.mouseData = (uint)dx; }
      Send((int)INPUT_MOUSE, m);
    }
  }
  public static void KeyTap(ushort vk) {
    KEYBDINPUT k = new KEYBDINPUT();
    k.wVk = vk; SendKey(k);
    System.Threading.Thread.Sleep(10);
    k.dwFlags = KEYEVENTF_KEYUP; SendKey(k);
  }
  public static void KeyUpDown(ushort vk, bool up) {
    KEYBDINPUT k = new KEYBDINPUT();
    k.wVk = vk; if (up) k.dwFlags = KEYEVENTF_KEYUP; SendKey(k);
  }
  public static void TypeText(string text) {
    foreach (char c in text) {
      KEYBDINPUT down = new KEYBDINPUT();
      down.wScan = c; down.dwFlags = KEYEVENTF_UNICODE; SendKey(down);
      KEYBDINPUT up = new KEYBDINPUT();
      up.wScan = c; up.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP; SendKey(up);
      System.Threading.Thread.Sleep(5);
    }
  }
  public static string[] ListWindows() {
    var list = new List<string>();
    EnumWindows((h, l) => {
      if (IsWindowVisible(h)) {
        int len = GetWindowTextLength(h);
        if (len > 0) {
          var sb = new StringBuilder(len + 2);
          GetWindowText(h, sb, sb.Capacity);
          uint pid; GetWindowThreadProcessId(h, out pid);
          string t = (sb.ToString() ?? "").Replace((char)9, ' ').Trim();
          if (t.Length > 0) list.Add(h.ToInt64() + ((char)9).ToString() + pid + ((char)9).ToString() + t);
        }
      }
      return true;
    }, IntPtr.Zero);
    return list.ToArray();
  }
}
"@

[void][AxWin]::SetProcessDPIAware()

function Get-VirtualScreen {
  $x = [AxWin]::GetSystemMetrics(76); $y = [AxWin]::GetSystemMetrics(77)
  $w = [AxWin]::GetSystemMetrics(78); $h = [AxWin]::GetSystemMetrics(79)
  @{ x = $x; y = $y; w = $w; h = $h }
}

function Invoke-Screenshot($req) {
  $vs = Get-VirtualScreen
  $x = if ($null -ne $req.x) { [int]$req.x } else { [int]$vs.x }
  $y = if ($null -ne $req.y) { [int]$req.y } else { [int]$vs.y }
  $w = if ($null -ne $req.w) { [int]$req.w } else { [int]$vs.w }
  $h = if ($null -ne $req.h) { [int]$req.h } else { [int]$vs.h }
  $quality = if ($null -ne $req.quality) { [int]$req.quality } else { 80 }
  if ($w -lt 1 -or $h -lt 1) { return @{ ok = $false; error = "bad capture rect" } }
  try {
    $bmp = New-Object System.Drawing.Bitmap($w, $h)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($x, $y, 0, 0, (New-Object System.Drawing.Size($w, $h)))
    $g.Dispose()
    $ms = New-Object System.IO.MemoryStream
    $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
    $ep = New-Object System.Drawing.Imaging.EncoderParameters(1)
    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [long]$quality)
    $bmp.Save($ms, $codec, $ep)
    $bmp.Dispose()
    $ep.Dispose()
    @{ ok = $true; base64 = [Convert]::ToBase64String($ms.ToArray()); mime = 'image/jpeg' }
  } catch {
    @{ ok = $false; error = "capture failed: $($_.Exception.Message)" }
  }
}

# ---------------------------------------------------------------- structure

$script:UiaReady = $false
function Ensure-Uia {
  if ($script:UiaReady) { return }
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
  $script:UiaReady = $true
}

# OLEACC access. Two hard-won invariants (both verified live):
#   1. The literal local Guid + local obj call shape - a Guid read from a
#      script variable reproducibly returns nothing.
#   2. The IAccessible object must NOT escape the function that obtained
#      it - the RCW arrives broken at call sites. All reads (and the
#      default action) therefore happen inside, and only primitives return.
#   3. MSAA IDispatch reads must run OUTSIDE any active CacheRequest:
#      inside one, the late-bound calls return nothing. The walk therefore
#      only collects hwnds; enrichment is a second pass after the pop.
function Get-MsaFacts([int64]$hwndLong) {
  $obj = $null
  $iid = [Guid]'618736e0-3c3d-11cf-810c-00aa00389b71'
  $hr = [AxWin]::AccessibleObjectFromWindow([IntPtr][int64]$hwndLong, [uint32]'0xFFFFFFFC', [ref]$iid, [ref]$obj)
  if ($hr -ne 0 -or $null -eq $obj) { return $null }
  $facts = @{ role = $null; value = $null; state = $null; action = $null; ok = $true }
  try { $facts.role = $obj.accRole(0) } catch {}
  try { $facts.value = [string]$obj.accValue(0) } catch {}
  try { $facts.state = $obj.accState(0) } catch {}
  try { $a = [string]$obj.accDefaultAction(0); if ($a) { $facts.action = $a } } catch {}
  return $facts
}
function Invoke-MsaDefault([int64]$hwndLong) {
  $obj = $null
  $iid = [Guid]'618736e0-3c3d-11cf-810c-00aa00389b71'
  $hr = [AxWin]::AccessibleObjectFromWindow([IntPtr][int64]$hwndLong, [uint32]'0xFFFFFFFC', [ref]$iid, [ref]$obj)
  if ($hr -ne 0 -or $null -eq $obj) { return $false }
  try { [void]$obj.accDoDefaultAction(0); return $true } catch { return $false }
}

# UIA ControlType (ProgrammaticName minus prefix) -> axuse role vocabulary.
$UiaRoleMap = @{
  Button='button'; CheckBox='checkbox'; RadioButton='radio'; MenuItem='menuitem'; Menu='menu';
  MenuBar='menubar'; Edit='textfield'; Document='document'; Text='text'; Image='image';
  Slider='slider'; ComboBox='combobox'; TabItem='tab'; Tab='tabs'; Table='table'; DataGrid='grid';
  DataItem='item'; TreeItem='treeitem'; Tree='outline'; ListItem='listitem'; List='list';
  Window='window'; Pane='pane'; Group='group'; ToolBar='toolbar'; StatusBar='statusbar';
  ScrollBar='scrollbar'; Thumb='handle'; Hyperlink='link'; ProgressBar='progress';
  Spinner='incrementor'; Custom='custom'; TitleBar='titlebar'; Separator='separator';
  Header='header'; HeaderItem='headeritem'; Calendar='calendar'; SplitButton='splitbutton';
}

# MSAA role ints (oleacc.h) -> axuse role vocabulary. Anchors verified live:
# 41 statictext, 42 text, 43 pushbutton, 44 checkbutton.
$MsaRoleMap = @{
  1='titlebar'; 2='menubar'; 3='scrollbar'; 9='window'; 11='menu'; 12='menuitem';
  13='tooltip'; 15='document'; 16='pane'; 18='dialog'; 20='group'; 21='separator';
  22='toolbar'; 23='statusbar'; 24='table'; 25='columnheader'; 27='column'; 28='row';
  29='cell'; 30='link'; 33='list'; 34='listitem'; 35='outline'; 36='treeitem';
  37='tab'; 38='propertypage'; 40='image'; 41='text'; 42='textfield'; 43='button';
  44='checkbox'; 45='radio'; 46='combobox'; 47='droplist'; 48='progress'; 51='slider';
  52='incrementor'; 60='tabs';
}

# UIA types that carry no information for an agent row; these trigger the
# MSAA enrichment path when the element owns an hwnd.
$GenericRoles = @('pane', 'custom', 'unknown', 'group')

$ActRoles = @('button','checkbox','radio','menuitem','textfield','textarea','popup','tab','link','listitem','treeitem','combobox','option')

# Bounding rectangles can arrive as infinities (XAML islands before layout)
# or far-off sentinels â€” omit those instead of crashing the int casts.
function Convert-Bounds($rect) {
  if ($null -eq $rect) { return $null }
  $x = [double]$rect.X; $y = [double]$rect.Y
  $w = [double]$rect.Width; $h = [double]$rect.Height
  if (-not [double]::IsFinite($x) -or -not [double]::IsFinite($y) -or
      -not [double]::IsFinite($w) -or -not [double]::IsFinite($h)) { return $null }
  if ($w -le 0 -or $h -le 0 -or [Math]::Abs($x) -gt 1e8 -or [Math]::Abs($y) -gt 1e8) { return $null }
  return @{ x = [int]$x; y = [int]$y; w = [int]$w; h = [int]$h }
}

# Resolve the target's top-level hwnds. hwnd enumeration first (fast, no UIA
# round trips); a pid that owns no enumerated window falls back to a UIA
# ProcessIdProperty search, which catches multi-process browsers whose
# window moved to a sibling process.
function Get-AxTarget($req) {
  $want = if ($null -ne $req.pid) { "pid $($req.pid)" } elseif ($req.name) { "name `"$($req.name)`"" } else { "frontmost app" }
  $rows = [AxWin]::ListWindows() | ForEach-Object {
    $p = $_ -split "`t", 3
    [pscustomobject]@{ hwnd = [int64]$p[0]; pid = [int]$p[1]; title = [string]$p[2] }
  }
  $picked = @()
  $targetPid = 0
  if ($null -ne $req.pid) {
    $targetPid = [int]$req.pid
    $picked = @($rows | Where-Object { $_.pid -eq $targetPid })
  } elseif ($req.name) {
    # Name is an agent-supplied selector, not a PowerShell wildcard pattern:
    # treat brackets, asterisks and question marks literally so a malformed
    # or untrusted name cannot broaden the target window set.
    $nameQuery = [string]$req.name
    $picked = @($rows | Where-Object {
      $_.title.IndexOf($nameQuery, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
    })
    if (-not $picked.Count) {
      $byProc = @($rows | Where-Object {
        try { (Get-Process -Id $_.pid -ErrorAction Stop).ProcessName -ieq $req.name } catch { $false }
      })
      if ($byProc.Count) { $picked = $byProc }
    }
    if ($picked.Count) { $targetPid = [int]$picked[0].pid }
  } else {
    $fg = [AxWin]::GetForegroundWindow()
    $fgRow = $null
    if ($fg -ne [IntPtr]::Zero) {
      $fgInt = [int64]$fg
      $fgRow = $rows | Where-Object { $_.hwnd -eq $fgInt } | Select-Object -First 1
    }
    if ($null -eq $fgRow) {
      $fgPid = 0
      [void][AxWin]::GetWindowThreadProcessId($fg, [ref]$fgPid)
      $fgRow = $rows | Where-Object { $_.pid -eq $fgPid } | Select-Object -First 1
    }
    if ($null -eq $fgRow) { return @{ err = 'no_process'; want = $want } }
    $targetPid = [int]$fgRow.pid
    $picked = @($rows | Where-Object { $_.pid -eq $targetPid })
  }
  if (-not $picked.Count -and $targetPid -ne 0) {
    try {
      Ensure-Uia
      $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ProcessIdProperty, $targetPid)
      $uiaWins = @([System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $cond))
      if ($uiaWins.Count) {
        $picked = @($uiaWins | ForEach-Object {
          $h = $_.Current.NativeWindowHandle
          if ($h -ne 0) { [pscustomobject]@{ hwnd = [int64]$h; pid = $targetPid; title = [string]$_.Current.Name } }
        } | Where-Object { $_ })
      }
    } catch {}
  }
  if (-not $picked.Count) { return @{ err = 'no_process'; want = $want } }
  $appName = ''
  try { $appName = (Get-Process -Id $targetPid -ErrorAction Stop).ProcessName } catch {}
  if (-not $appName) { $appName = $picked[0].title }
  # A hung target would block every UIA read: probe the window thread first
  # (WM_NULL with SMTO_ABORTIFHUNG, the same discipline agent-desktop uses).
  foreach ($w in $picked) {
    $result = [UIntPtr]::Zero
    $okPtr = [AxWin]::SendMessageTimeoutW([IntPtr][int64]$w.hwnd, 0, [UIntPtr]::Zero, $null, 2, 2000, [ref]$result)
    if ($okPtr -eq [IntPtr]::Zero) {
      return @{ err = 'unresponsive'; want = "$($w.title) (hwnd $($w.hwnd))" }
    }
  }
  return @{ err = $null; hwnds = @($picked | ForEach-Object { [IntPtr][int64]$_.hwnd }); pid = $targetPid; app = $appName; window_count = $picked.Count }
}

function New-AxCacheRequest {
  $req = New-Object System.Windows.Automation.CacheRequest
  $req.Add([System.Windows.Automation.AutomationElement]::NameProperty)
  $req.Add([System.Windows.Automation.AutomationElement]::ControlTypeProperty)
  $req.Add([System.Windows.Automation.AutomationElement]::BoundingRectangleProperty)
  $req.Add([System.Windows.Automation.AutomationElement]::IsEnabledProperty)
  $req.Add([System.Windows.Automation.AutomationElement]::IsKeyboardFocusableProperty)
  $req.Add([System.Windows.Automation.AutomationElement]::ClassNameProperty)
  $req.Add([System.Windows.Automation.AutomationElement]::AutomationIdProperty)
  $req.Add([System.Windows.Automation.AutomationElement]::NativeWindowHandleProperty)
  $req.Add([System.Windows.Automation.ValuePattern]::Pattern)
  $req.Add([System.Windows.Automation.ValuePattern]::ValueProperty)
  $req.Add([System.Windows.Automation.InvokePattern]::Pattern)
  $req.Add([System.Windows.Automation.TogglePattern]::Pattern)
  $req.Add([System.Windows.Automation.ExpandCollapsePattern]::Pattern)
  $req.Add([System.Windows.Automation.SelectionItemPattern]::Pattern)
  $req.Add([System.Windows.Automation.ScrollItemPattern]::Pattern)
  return $req
}

function Get-CachedRole($el) {
  try {
    $pn = [string]$el.Cached.ControlType.ProgrammaticName
    $key = $pn -replace '^ControlType\.', ''
    if ($UiaRoleMap.ContainsKey($key)) { return $UiaRoleMap[$key] }
    return $key.ToLower()
  } catch { return 'unknown' }
}

function Test-CachedPattern($el, $pattern) {
  try { return ($null -ne $el.GetCachedPattern($pattern)) } catch { return $false }
}

# Resolve a "0/win/child/grandchild" path to a live element. Live = Current
# reads, no cache: actions must see the element's state now, not at snapshot
# time. Returns $null when any hop is gone (stale).
function Resolve-AxPath($hwnds, $path) {
  $segs = @($path -split '/')
  if ($segs.Count -lt 2) { return $null }
  $widx = 0
  if (-not [int]::TryParse($segs[1], [ref]$widx)) { return $null }
  if ($widx -lt 0 -or $widx -ge $hwnds.Count) { return $null }
  $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
  $el = [System.Windows.Automation.AutomationElement]::FromHandle($hwnds[$widx])
  if ($null -eq $el) { return $null }
  for ($i = 2; $i -lt $segs.Count; $i++) {
    $n = 0
    if (-not [int]::TryParse($segs[$i], [ref]$n) -or $n -lt 0 -or $n -gt 100000) { return $null }
    $child = $walker.GetFirstChild($el)
    while ($n -gt 0 -and $null -ne $child) {
      $child = $walker.GetNextSibling($child)
      $n--
    }
    if ($null -eq $child) { return $null }
    $el = $child
  }
  return $el
}

function Get-ElementHwnd($el) {
  try { return [IntPtr]$el.Current.NativeWindowHandle } catch { return [IntPtr]::Zero }
}

# Walk-phase row: UIA cached facts only. MSAA enrichment happens in a second
# pass (Enrich-AxRows) after the CacheRequest is popped â€” MSAA IDispatch
# reads return nothing while a request is active (verified live).
function Convert-AxRow($el, $path, $parentIdx, $hwndCollector) {
  $title = ''
  $className = ''
  $automationId = ''
  $nativeWindowHandle = 0
  try { $title = [string]$el.Cached.Name } catch {}
  try { $className = [string]$el.Cached.ClassName } catch {}
  try { $automationId = [string]$el.Cached.AutomationId } catch {}
  try { $nativeWindowHandle = [int64]$el.Cached.NativeWindowHandle } catch {}
  if ($title.Length -gt 120) { $title = $title.Substring(0, 117) + '...' }
  $roleName = Get-CachedRole $el
  $value = $null
  try {
    $vp = $el.GetCachedPattern([System.Windows.Automation.ValuePattern]::Pattern)
    if ($vp) { $value = [string]$vp.Cached.Value }
  } catch {}
  $enabled = $true
  try { $enabled = [bool]$el.Cached.IsEnabled } catch {}
  $act = (Test-CachedPattern $el ([System.Windows.Automation.InvokePattern]::Pattern)) -or
         (Test-CachedPattern $el ([System.Windows.Automation.SelectionItemPattern]::Pattern)) -or
         (Test-CachedPattern $el ([System.Windows.Automation.TogglePattern]::Pattern)) -or
         (Test-CachedPattern $el ([System.Windows.Automation.ExpandCollapsePattern]::Pattern))
  $bounds = $null
  try { $bounds = Convert-Bounds $el.Cached.BoundingRectangle } catch {}
  $row = [ordered]@{ path = $path; p = $parentIdx; role = $roleName }
  if ($title) { $row.title = $title }
  if ($className) { $row.class_name = $className }
  if ($automationId) { $row.automation_id = $automationId }
  if ($nativeWindowHandle) { $row.native_window_handle = $nativeWindowHandle }
  if ($null -ne $value -and $value -ne '') {
    if ($value.Length -gt 200) { $value = $value.Substring(0, 197) + '...' }
    $row.value = $value
  }
  if ($bounds) { $row.x = $bounds.x; $row.y = $bounds.y; $row.w = $bounds.w; $row.h = $bounds.h }
  if (-not $enabled) { $row.enabled = $false }
  if ($act) { $row.act = $true }
  if ($GenericRoles -contains $roleName) {
    $walkHwnd = [IntPtr]::Zero
    try { $walkHwnd = [IntPtr]$el.Cached.NativeWindowHandle } catch {}
    if ($walkHwnd -ne [IntPtr]::Zero) { [void]$hwndCollector.Add([int64]$walkHwnd) } else { [void]$hwndCollector.Add(0) }
  } else {
    [void]$hwndCollector.Add(0)
  }
  return $row
}

# Second pass: rows whose walk role was generic get their real role, value
# and affordance from MSAA (HWND-based Win32/WinForms elements the managed
# UIA client wraps as Pane). Rows and collector indices are aligned.
# The OLEACC call is inlined per element (not via Get-Msa): the exact
# literal-Guid/local-obj shape below is the one verified working; wrapping
# it in a helper reproducibly lost the object reference here.
function Enrich-AxRows($nodes, $hwndCollector) {
  for ($i = 0; $i -lt $nodes.Count; $i++) {
    $h = $hwndCollector[$i]
    if (-not $h) { continue }
    $facts = Get-MsaFacts ([int64]$h)
    if ($null -eq $facts) { continue }
    $row = $nodes[$i]
    if ($null -ne $facts.role -and $MsaRoleMap.ContainsKey([int]$facts.role)) {
      $mapped = $MsaRoleMap[[int]$facts.role]
      if (-not ($GenericRoles -contains $mapped)) { $row.role = $mapped }
    }
    if (($null -eq $row.value -or $row.value -eq '') -and $facts.value) {
      $v = $facts.value
      if ($v.Length -gt 200) { $v = $v.Substring(0, 197) + '...' }
      $row.value = $v
    }
    if ($row.act -ne $true -and $facts.action) { $row.act = $true }
  }
}

function Invoke-AxSnapshot($req) {
  Ensure-Uia
  $target = Get-AxTarget $req
  if ($target.err) { return @{ ok = $false; error = $target.err; want = $target.want } }
  $maxNodes = if ($null -ne $req.max_nodes) { [int]$req.max_nodes } else { 250 }
  $maxDepth = if ($null -ne $req.max_depth) { [int]$req.max_depth } else { 10 }
  $nodes = New-Object System.Collections.ArrayList
  $hwndCollector = New-Object System.Collections.ArrayList
  [void]$nodes.Add([ordered]@{ path = '0'; p = -1; role = 'application'; title = $target.app })
  [void]$hwndCollector.Add(0)
  $truncatedChildren = 0
  $hitMaxNodes = $false
  $hitMaxDepth = $false
  $maxSiblings = if ($null -ne $req.max_siblings) { [Math]::Max(1, [int]$req.max_siblings) } else { 10000 }
  $deadlineMs = if ($null -ne $req.deadline_ms) { [Math]::Max(100, [int]$req.deadline_ms) } else { 10000 }
  $hitMaxSiblings = $false
  $hitDeadline = $false
  $walkFailures = New-Object System.Collections.ArrayList
  $clock = [System.Diagnostics.Stopwatch]::StartNew()
  $seenRuntimeIds = New-Object 'System.Collections.Generic.HashSet[string]'
  $cache = New-AxCacheRequest
  [void]$cache.Activate()
  try {
    # Children come from FindAll, not TreeWalker navigation: on this managed
    # stack the CacheRequest populates FindAll-obtained elements (one batched
    # cross-process read per node) but returns empty caches for walker-
    # obtained elements â€” measured live in both shapes.
    $kidsScope = [System.Windows.Automation.TreeScope]::Children
    $anyCond = [System.Windows.Automation.Condition]::TrueCondition
    $queue = New-Object System.Collections.Queue
    for ($wi = 0; $wi -lt $target.hwnds.Count; $wi++) {
      $winEl = [System.Windows.Automation.AutomationElement]::FromHandle($target.hwnds[$wi])
      if ($null -ne $winEl) { $queue.Enqueue(@{ el = $winEl; depth = 1; path = "0/$wi"; parent = 0 }) }
    }
    while ($queue.Count -gt 0) {
      if ($clock.ElapsedMilliseconds -ge $deadlineMs) { $hitDeadline = $true; break }
      $item = $queue.Dequeue()
      try {
        $rid = (($item.el.GetRuntimeId() | ForEach-Object { [string]$_ }) -join '.')
        if ($rid -and -not $seenRuntimeIds.Add($rid)) { continue }
      } catch {}
      $idx = $nodes.Count
      [void]$nodes.Add((Convert-AxRow $item.el $item.path $item.parent $hwndCollector))
      if ($nodes.Count -ge $maxNodes) { $hitMaxNodes = $true; break }
      if ($item.depth -ge $maxDepth) { $hitMaxDepth = $true; continue }
      $children = @()
      try { $children = @($item.el.FindAll($kidsScope, $anyCond)) }
      catch {
        if ($walkFailures.Count -lt 32) { [void]$walkFailures.Add([ordered]@{ path = $item.path; error = $_.Exception.Message }) }
        continue
      }
      if ($children.Count -gt $maxSiblings) {
        $hitMaxSiblings = $true
        $truncatedChildren += ($children.Count - $maxSiblings)
      }
      $childLimit = [Math]::Min($children.Count, $maxSiblings)
      for ($childIndex = 0; $childIndex -lt $childLimit; $childIndex++) {
        $child = $children[$childIndex]
        if ($nodes.Count + $queue.Count -ge $maxNodes) {
          $truncatedChildren += ($children.Count - $childIndex)
          break
        }
        $queue.Enqueue(@{ el = $child; depth = $item.depth + 1; path = "$($item.path)/$childIndex"; parent = $idx })
      }
    }
  } finally { $cache.Pop() }
  Enrich-AxRows $nodes $hwndCollector
  # @() unwraps the ArrayList: ConvertTo-Json serializes ArrayList as an
  # index-keyed object, object[] as a real JSON array.
  $flatNodes = @($nodes)
  return @{
    ok = $true; app = $target.app; pid = $target.pid
    window_count = $target.window_count
    nodes = $flatNodes
    truncated_children = $truncatedChildren
    hit_max_nodes = $hitMaxNodes
    hit_max_depth = $hitMaxDepth
    hit_max_siblings = $hitMaxSiblings
    hit_deadline = $hitDeadline
    walk_failures = @($walkFailures)
  }
}

function Get-LiveActions($el) {
  $actions = New-Object System.Collections.Generic.List[string]
  $p = $null
  if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$p)) { [void]$actions.Add('click') }
  $p = $null
  if ($el.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$p)) { [void]$actions.Add('select') }
  $p = $null
  if ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$p)) { [void]$actions.Add('toggle') }
  $p = $null
  if ($el.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$p)) { [void]$actions.Add('expand'); [void]$actions.Add('collapse') }
  $p = $null
  if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$p)) {
    if (-not $p.Current.IsReadOnly) { [void]$actions.Add('set_value') }
  }
  $p = $null
  if ($el.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$p)) { [void]$actions.Add('scroll_to') }
  $hwnd = Get-ElementHwnd $el
  if ($hwnd -ne [IntPtr]::Zero) {
    $facts = Get-MsaFacts ([int64]$hwnd)
    if ($null -ne $facts -and $facts.action) {
      if (-not $actions.Contains('click')) { [void]$actions.Add("msaa:$($facts.action)".ToLower()) }
    }
  }
  return $actions.ToArray()
}

function Invoke-AxRead($req) {
  Ensure-Uia
  $target = Get-AxTarget $req
  if ($target.err) { return @{ ok = $false; error = $target.err; want = $target.want } }
  $el = Resolve-AxPath $target.hwnds ([string]$req.path)
  if ($null -eq $el) { return @{ ok = $false; error = 'stale_path' } }
  $title = ''
  try { $title = [string]$el.Current.Name } catch {}
  $roleName = 'unknown'
  try {
    $pn = [string]$el.Current.ControlType.ProgrammaticName
    $key = $pn -replace '^ControlType\.', ''
    if ($UiaRoleMap.ContainsKey($key)) { $roleName = $UiaRoleMap[$key] } else { $roleName = $key.ToLower() }
  } catch {}
  $value = $null
  $vp = $null
  if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
    try { $value = [string]$vp.Current.Value } catch {}
  }
  $bounds = $null
  try { $bounds = Convert-Bounds $el.Current.BoundingRectangle } catch {}
  $enabled = $true
  try { $enabled = [bool]$el.Current.IsEnabled } catch {}
  $focusable = $false
  try { $focusable = [bool]$el.Current.IsKeyboardFocusable } catch {}
  $hwnd = Get-ElementHwnd $el
  if (($GenericRoles -contains $roleName) -and $hwnd -ne [IntPtr]::Zero) {
    $facts = Get-MsaFacts ([int64]$hwnd)
    if ($null -ne $facts) {
      if ($null -ne $facts.role -and $MsaRoleMap.ContainsKey([int]$facts.role)) {
        $mapped = $MsaRoleMap[[int]$facts.role]
        if (-not ($GenericRoles -contains $mapped)) { $roleName = $mapped }
      }
      if ($null -eq $value -and $facts.value) { $value = $facts.value }
    }
  }
  $element = [ordered]@{ role = $roleName }
  if ($title) { $element.title = $title }
  if ($null -ne $value -and $value -ne '') { $element.value = $value }
  if ($bounds) { $element.bounds = $bounds }
  $element.enabled = $enabled
  $element.focusable = $focusable
  $acts = Get-LiveActions $el
  if ($acts.Count) { $element.actions = $acts }
  return @{ ok = $true; app = $target.app; pid = $target.pid; element = $element }
}

function Invoke-AxClick($req) {
  Ensure-Uia
  $target = Get-AxTarget $req
  if ($target.err) { return @{ ok = $false; error = $target.err; want = $target.want } }
  $el = Resolve-AxPath $target.hwnds ([string]$req.path)
  if ($null -eq $el) { return @{ ok = $false; error = 'stale_path' } }
  $p = $null
  if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$p)) {
    try { $p.Invoke(); return @{ ok = $true; via = 'InvokePattern' } } catch {}
  }
  $p = $null
  if ($el.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$p)) {
    try { $p.Select(); return @{ ok = $true; via = 'SelectionItemPattern' } } catch {}
  }
  $p = $null
  if ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$p)) {
    try { $p.Toggle(); return @{ ok = $true; via = 'TogglePattern' } } catch {}
  }
  $p = $null
  if ($el.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$p)) {
    try {
      if ([int]$p.Current.ExpandCollapseState -eq 0) { [void]$p.Expand() } else { [void]$p.Collapse() }
      return @{ ok = $true; via = 'ExpandCollapsePattern' }
    } catch {}
  }
  $hwnd = Get-ElementHwnd $el
  if ($hwnd -ne [IntPtr]::Zero) {
    $facts = Get-MsaFacts ([int64]$hwnd)
    if ($null -ne $facts -and $facts.action -and (Invoke-MsaDefault ([int64]$hwnd))) {
      return @{ ok = $true; via = "msaa:$($facts.action)" }
    }
  }
  if ($req.fallback_to_coords -eq $false) {
    return @{ ok = $false; error = 'not_clickable'; detail = 'no UIA pattern, no MSAA default action, coordinate fallback disabled' }
  }
  try { [void]$el.SetFocus() } catch {}
  $center = $null
  try {
    $pt = $el.GetClickablePoint()
    $center = @{ x = [int]$pt.X; y = [int]$pt.Y }
  } catch {}
  if ($null -eq $center) {
    try {
      $bounds = Convert-Bounds $el.Current.BoundingRectangle
      if ($bounds) { $center = @{ x = $bounds.x + [int]($bounds.w / 2); y = $bounds.y + [int]($bounds.h / 2) } }
    } catch {}
  }
  if ($null -eq $center) {
    return @{ ok = $false; error = 'not_clickable'; detail = 'element exposes no pattern, no MSAA action, and no usable bounds' }
  }
  [void][AxWin]::SetCursorPos($center.x, $center.y)
  [AxWin]::ClickButton('left', $false, 0)
  return @{ ok = $true; via = 'coordinate-fallback'; center = @($center.x, $center.y) }
}

function Invoke-AxSet($req) {
  Ensure-Uia
  $target = Get-AxTarget $req
  if ($target.err) { return @{ ok = $false; error = $target.err; want = $target.want } }
  $el = Resolve-AxPath $target.hwnds ([string]$req.path)
  if ($null -eq $el) { return @{ ok = $false; error = 'stale_path' } }
  $value = [string]$req.value
  $vp = $null
  if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
    if ($vp.Current.IsReadOnly) {
      return @{ ok = $false; error = 'not_writable'; detail = 'ValuePattern reports read-only' }
    }
    try {
      [void]$vp.SetValue($value)
      $readBack = ''
      try { $readBack = [string]$vp.Current.Value } catch {}
      return @{ ok = $true; set = $value; readBack = $readBack; verified = ($readBack -ceq $value); via = 'ValuePattern' }
    } catch {
      return @{ ok = $false; error = 'not_writable'; detail = "ValuePattern.SetValue: $($_.Exception.Message)" }
    }
  }
  $hwnd = Get-ElementHwnd $el
  if ($hwnd -ne [IntPtr]::Zero) {
    $editish = $false
    try { $editish = ([string]$el.Current.ClassName) -match 'EDIT' } catch {}
    if (-not $editish) {
      $facts = Get-MsaFacts ([int64]$hwnd)
      if ($null -ne $facts -and $facts.role -eq 42) { $editish = $true }
    }
    if ($editish) {
      [void][AxWin]::SetWindowText($hwnd, 0x000C, [IntPtr]::Zero, $value)
      $sb = New-Object System.Text.StringBuilder ([System.Math]::Max(256, $value.Length + 16))
      [void][AxWin]::GetWindowText2($hwnd, 0x000D, [IntPtr]$sb.Capacity, $sb)
      $readBack = $sb.ToString()
      return @{ ok = $true; set = $value; readBack = $readBack; verified = ($readBack -ceq $value); via = 'WM_SETTEXT' }
    }
  }
  $acts = (Get-LiveActions $el) -join ', '
  return @{ ok = $false; error = 'not_writable'; detail = "no writable value (available: $(if ($acts) { $acts } else { 'none' }))" }
}

function Invoke-AxAction($req) {
  Ensure-Uia
  $target = Get-AxTarget $req
  if ($target.err) { return @{ ok = $false; error = $target.err; want = $target.want } }
  $el = Resolve-AxPath $target.hwnds ([string]$req.path)
  if ($null -eq $el) { return @{ ok = $false; error = 'stale_path' } }
  $action = [string]$req.action
  if ($action -eq 'clear') {
    $clearReq = [pscustomobject]@{ path = $req.path; pid = $req.pid; name = $req.name; front = $req.front; value = '' }
    $result = Invoke-AxSet $clearReq
    if ($result.ok) { $result.action = 'clear' }
    return $result
  }

  if ($action -eq 'focus') {
    try {
      [void]$el.SetFocus()
      $focused = [System.Windows.Automation.AutomationElement]::FocusedElement
      $verified = ($null -ne $focused -and $focused.Equals($el))
      if ($verified) { return @{ ok = $true; verified = $true; via = 'UIA.SetFocus' } }
      return @{ ok = $false; error = 'postcondition_failed'; detail = 'SetFocus returned but the target was not the focused element' }
    } catch { return @{ ok = $false; error = 'action_unavailable'; detail = "SetFocus: $($_.Exception.Message)" } }
  }

  if ($action -in @('toggle', 'check', 'uncheck')) {
    $p = $null
    $hasUiaToggle = $el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$p)
    $hwnd = Get-ElementHwnd $el
    $facts = if ($hwnd -ne [IntPtr]::Zero) { Get-MsaFacts ([int64]$hwnd) } else { $null }
    $hasMsaaState = ($null -ne $facts -and $null -ne $facts.state)
    if (-not $hasUiaToggle -and -not $hasMsaaState) {
      return @{ ok = $false; error = 'action_unavailable'; detail = 'TogglePattern and MSAA state are not available' }
    }
    $usingMsaa = -not $hasUiaToggle
    try {
      if ($usingMsaa) {
        $state = [int]$facts.state
        $before = if (($state -band 0x10) -ne 0) { 1 } elseif (($state -band 0x20) -ne 0) { 2 } else { 0 }
      } else { $before = [int]$p.Current.ToggleState }
    } catch { return @{ ok = $false; error = 'uia_failed'; detail = "ToggleState: $($_.Exception.Message)" } }
    if ($action -eq 'check' -or $action -eq 'uncheck') {
      $desired = if ($action -eq 'check') { 1 } else { 0 }
      if ($before -eq $desired) { return @{ ok = $true; satisfied = $true; verified = $true; state_before = $before; state_after = $before; via = $(if ($usingMsaa) { 'MSAA' } else { 'TogglePattern' }) } }
    }
    try {
      if ($usingMsaa) {
        if ($null -eq $facts.action -or -not (Invoke-MsaDefault ([int64]$hwnd))) { throw 'MSAA default action was not available' }
      } else {
        try { $p.Toggle() }
        catch {
          # Some WinForms/UIA bridges advertise TogglePattern but reject the
          # call in a provider-specific state. If the same HWND exposes an
          # MSAA default action, use it and keep the postcondition check below.
          $uiaToggleError = $_.Exception.Message
          $msaaFallback = $hasMsaaState -and $null -ne $facts.action -and $hwnd -ne [IntPtr]::Zero
          if ($msaaFallback) { $msaaFallback = Invoke-MsaDefault ([int64]$hwnd) }
          if ($msaaFallback) { $usingMsaa = $true } else { throw "UIA Toggle: $uiaToggleError" }
        }
      }
    } catch { return @{ ok = $false; error = 'action_unavailable'; detail = "Toggle: $($_.Exception.Message)" } }
    try {
      if ($usingMsaa) {
        $afterFacts = Get-MsaFacts ([int64]$hwnd)
        $afterState = [int]$afterFacts.state
        $after = if (($afterState -band 0x10) -ne 0) { 1 } elseif (($afterState -band 0x20) -ne 0) { 2 } else { 0 }
      } else { $after = [int]$p.Current.ToggleState }
    } catch { $after = -1 }
    $verified = if ($action -eq 'toggle') { $after -ne $before -and $after -ge 0 } else { $after -eq $desired }
    if (-not $verified) { return @{ ok = $false; error = 'postcondition_failed'; detail = "ToggleState remained $after (wanted $action)"; state_before = $before; state_after = $after } }
    return @{ ok = $true; verified = $true; state_before = $before; state_after = $after; via = $(if ($usingMsaa) { 'MSAA' } else { 'TogglePattern' }) }
  }

  if ($action -eq 'select') {
    $p = $null
    if (-not $el.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$p)) {
      return @{ ok = $false; error = 'action_unavailable'; detail = 'SelectionItemPattern is not available' }
    }
    try { $p.Select() } catch { return @{ ok = $false; error = 'action_unavailable'; detail = "Select: $($_.Exception.Message)" } }
    try { $verified = [bool]$p.Current.IsSelected } catch { $verified = $false }
    if (-not $verified) { return @{ ok = $false; error = 'postcondition_failed'; detail = 'SelectionItemPattern did not report IsSelected=true' } }
    return @{ ok = $true; verified = $true; via = 'SelectionItemPattern' }
  }

  if ($action -eq 'expand' -or $action -eq 'collapse') {
    $p = $null
    if (-not $el.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$p)) {
      return @{ ok = $false; error = 'action_unavailable'; detail = 'ExpandCollapsePattern is not available' }
    }
    try { $before = [int]$p.Current.ExpandCollapseState } catch { return @{ ok = $false; error = 'uia_failed'; detail = "ExpandCollapseState: $($_.Exception.Message)" } }
    $desired = if ($action -eq 'expand') { 0 } else { 1 }
    if ($before -eq $desired) { return @{ ok = $true; satisfied = $true; verified = $true; state_before = $before; state_after = $before; via = 'ExpandCollapsePattern' } }
    try {
      if ($action -eq 'expand') { $p.Expand() } else { $p.Collapse() }
    } catch { return @{ ok = $false; error = 'action_unavailable'; detail = "${action}: $($_.Exception.Message)" } }
    try { $after = [int]$p.Current.ExpandCollapseState } catch { $after = -1 }
    if ($after -ne $desired) { return @{ ok = $false; error = 'postcondition_failed'; detail = "ExpandCollapseState became $after (wanted $action)"; state_before = $before; state_after = $after } }
    return @{ ok = $true; verified = $true; state_before = $before; state_after = $after; via = 'ExpandCollapsePattern' }
  }

  if ($action -eq 'scroll_to') {
    $p = $null
    if (-not $el.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$p)) {
      return @{ ok = $false; error = 'action_unavailable'; detail = 'ScrollItemPattern is not available' }
    }
    try { $p.ScrollIntoView(); return @{ ok = $true; verified = $false; via = 'ScrollItemPattern'; note = 'scroll delivery reported; UIA exposes no portable post-scroll visibility readback' } }
    catch { return @{ ok = $false; error = 'action_unavailable'; detail = "ScrollIntoView: $($_.Exception.Message)" } }
  }
  return @{ ok = $false; error = 'action_unavailable'; detail = "unsupported semantic action $action" }
}

function Invoke-Op($req) {
  switch ($req.op) {
    'screen_info' {
      $vs = Get-VirtualScreen
      @{ ok = $true; x = [int]$vs.x; y = [int]$vs.y; w = [int]$vs.w; h = [int]$vs.h }
    }
    'screenshot'  { Invoke-Screenshot $req }
    'move'   { [void][AxWin]::SetCursorPos([int]$req.x, [int]$req.y); @{ ok = $true } }
    'click'  {
      [void][AxWin]::SetCursorPos([int]$req.x, [int]$req.y)
      $interval = if ($null -ne $req.interval_ms) { [int]$req.interval_ms } else { 0 }
      [AxWin]::ClickButton([string]$req.button, [bool]$req.double, $interval)
      @{ ok = $true }
    }
    'down'   {
      if ($req.button -eq 'right') { [AxWin]::Button([AxWin]::MOUSEEVENTF_RIGHTDOWN, [AxWin]::MOUSEEVENTF_RIGHTDOWN) }
      elseif ($req.button -eq 'middle') { [AxWin]::Button([AxWin]::MOUSEEVENTF_MIDDLEDOWN, [AxWin]::MOUSEEVENTF_MIDDLEDOWN) }
      else { [AxWin]::Button([AxWin]::MOUSEEVENTF_LEFTDOWN, [AxWin]::MOUSEEVENTF_LEFTDOWN) }
      @{ ok = $true }
    }
    'up'     {
      if ($req.button -eq 'right') { [AxWin]::Button([AxWin]::MOUSEEVENTF_RIGHTUP, [AxWin]::MOUSEEVENTF_RIGHTUP) }
      elseif ($req.button -eq 'middle') { [AxWin]::Button([AxWin]::MOUSEEVENTF_MIDDLEUP, [AxWin]::MOUSEEVENTF_MIDDLEUP) }
      else { [AxWin]::Button([AxWin]::MOUSEEVENTF_LEFTUP, [AxWin]::MOUSEEVENTF_LEFTUP) }
      @{ ok = $true }
    }
    'wheel'  { [AxWin]::Wheel([int]$req.dx, [int]$req.dy); @{ ok = $true } }
    'key_down' { [AxWin]::KeyUpDown([int]$req.vk, $false); @{ ok = $true } }
    'key_up'   { [AxWin]::KeyUpDown([int]$req.vk, $true);  @{ ok = $true } }
    'key_tap'  { [AxWin]::KeyTap([int]$req.vk); @{ ok = $true } }
    'key_text' {
      $text = [string]$req.text
      # Long text pastes through the clipboard: one ctrl+v gesture instead of
      # two SendInput events plus a 5ms sleep per character (~200cps -> ~1 op).
      $via = 'unicode'
      if ($text.Length -ge 40) {
        try {
          Set-Clipboard -Value $text -ErrorAction Stop
          [AxWin]::KeyUpDown(0x11, $false)
          [AxWin]::KeyTap(0x56)
          [AxWin]::KeyUpDown(0x11, $true)
          $via = 'clipboard-paste'
        } catch {}
      }
      if ($via -eq 'unicode') { [AxWin]::TypeText($text) }
      @{ ok = $true; via = $via }
    }
    'windows'  {
      $rows = [AxWin]::ListWindows() | ForEach-Object {
        $p = $_ -split "`t", 3
        [ordered]@{ hwnd = [int64]$p[0]; pid = [int]$p[1]; title = [string]$p[2] }
      }
      @{ ok = $true; windows = @($rows) }
    }
    'activate' {
      $ok = $false
      if ($null -ne $req.hwnd) { $ok = [AxWin]::SetForegroundWindow([IntPtr][int64]$req.hwnd) }
      elseif ($null -ne $req.title) {
        $match = [AxWin]::ListWindows() | ForEach-Object {
          $p = $_ -split "`t", 3
          [pscustomobject]@{ hwnd = [int64]$p[0]; title = [string]$p[2] }
        } | Where-Object { $_.title -like "*$($req.title)*" } | Select-Object -First 1
        if ($match) { $ok = [AxWin]::SetForegroundWindow([IntPtr][int64]$match.hwnd) }
      }
      if ($ok) { @{ ok = $true } } else { @{ ok = $false; error = 'activate failed (window not found or foreground lock)' } }
    }
    'ax_snapshot' { Invoke-AxSnapshot $req }
    'ax_read'     { Invoke-AxRead $req }
    'ax_click'    { Invoke-AxClick $req }
    'ax_set'      { Invoke-AxSet $req }
    'ax_action'   { Invoke-AxAction $req }
    default { @{ ok = $false; error = "unknown op $($req.op)" } }
  }
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $res = $null
  try { $res = Invoke-Op ($line | ConvertFrom-Json) }
  catch { $res = @{ ok = $false; error = "uia_failed"; detail = "$_" } }
  try {
    [Console]::Out.WriteLine(($res | ConvertTo-Json -Compress -Depth 8))
    [Console]::Out.Flush()
  } catch { break }
}
