' 双击启动「项目Git 团队版」——不弹黑框
Option Explicit
Dim sh, fso, here
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)   ' ...\server
sh.CurrentDirectory = fso.GetParentFolderName(here)      ' 项目根目录
' 0 = 隐藏窗口，False = 不等待
sh.Run "node server/index.js", 0, False
WScript.Sleep 1200
sh.Run "http://127.0.0.1:8787", 1, False
