Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
dirActual = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = dirActual

localApp = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%")
pyw = localApp & "\Programs\Python\Python315\pythonw.exe"

If Not fso.FileExists(pyw) Then
    pyw = "pythonw"
End If

shell.Run """" & pyw & """ """ & dirActual & "\app.py"" --open", 0, False
