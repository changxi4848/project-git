' 双击停止「项目Git 团队版」——不弹黑框
Option Explicit
Dim wmi, procs, p, killed
Set wmi = GetObject("winmgmts:\\.\root\cimv2")
Set procs = wmi.ExecQuery("SELECT ProcessId, CommandLine FROM Win32_Process WHERE Name='node.exe'")
killed = 0
For Each p In procs
  If Not IsNull(p.CommandLine) Then
    If InStr(p.CommandLine, "server/index.js") > 0 Then
      On Error Resume Next
      wmi.Get("Win32_Process.Handle='" & p.ProcessId & "'").Terminate()
      If Err.Number = 0 Then killed = killed + 1
      On Error GoTo 0
    End If
  End If
Next
If killed = 0 Then
  MsgBox "没有正在运行的服务端。", 64, "项目Git"
Else
  MsgBox "已停止 " & killed & " 个服务端进程。", 64, "项目Git"
End If
