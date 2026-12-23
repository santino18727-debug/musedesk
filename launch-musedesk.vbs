' launch-musedesk.vbs — Démarre MuseDesk : serveur statique local (caché) + navigateur
' Double-clic depuis le raccourci bureau.
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "C:\Dev\musedesk"

' Démarre le serveur HTTP en arrière-plan, fenêtre cachée (0).
' Ecoute sur 127.0.0.1 seulement (jamais 0.0.0.0 : tout le depot serait servi au
' reseau), et une seule instance : on ne relance pas si MuseDesk repond deja.
Function ServeurRepond()
  Dim http
  ServeurRepond = False
  On Error Resume Next
  Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  http.setTimeouts 500, 500, 500, 500
  http.open "GET", "http://127.0.0.1:8000/manifest.json", False
  http.send
  If Err.Number = 0 Then ServeurRepond = (InStr(http.responseText, "MuseDesk") > 0)
  Err.Clear
End Function
If Not ServeurRepond() Then sh.Run "python -m http.server 8000 --bind 127.0.0.1", 0, False

' Laisse le serveur démarrer, puis ouvre l'app dans le navigateur par défaut.
WScript.Sleep 1200

' Profil Chrome impose : la bibliotheque (IndexedDB) est propre a chaque profil,
' le profil actif du moment pourrait donc afficher une bibliotheque vide.
chrome = sh.ExpandEnvironmentStrings("%ProgramFiles%") & "\Google\Chrome\Application\chrome.exe"
If CreateObject("Scripting.FileSystemObject").FileExists(chrome) Then
  sh.Run """" & chrome & """ --profile-directory=""Default"" ""http://localhost:8000/index.html""", 1, False
Else
  sh.Run "http://localhost:8000/index.html", 1, False
End If
