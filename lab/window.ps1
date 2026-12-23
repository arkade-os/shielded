# Minimises, restores or only describes the window of one program: window.ps1 <process id> <minimise|restore|ask>
param([uint32]$Id, [string]$Do)
Add-Type @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text;
public static class Lab {
  delegate bool Each(IntPtr window, IntPtr more);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr more);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint id);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int how);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr window);
  public static Dictionary<IntPtr, string> Visible(uint program) {
    var found = new Dictionary<IntPtr, string>();
    EnumWindows((window, more) => {
      uint id; var text = new StringBuilder(200);
      GetWindowThreadProcessId(window, out id); GetWindowText(window, text, 200);
      if (id == program && IsWindowVisible(window)) found[window] = text.ToString();
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
'@
$windows = [Lab]::Visible($Id)
$window = $windows.Keys | Where-Object { $windows[$_] -eq 'Shielded' } | Select-Object -First 1
if ($window -and $Do -ne 'ask') { [void][Lab]::ShowWindow($window, $(if ($Do -eq 'minimise') { 6 } else { 9 })) }
$state = if (!$window) { 'not found' } elseif ([Lab]::IsIconic($window)) { 'minimised' } else { 'open' }
"$state, one of $($windows.Count) windows: " + (($windows.Values | ForEach-Object { "'$_'" }) -join ', ')
