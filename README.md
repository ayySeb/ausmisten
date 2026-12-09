# Ausmisten

Liked Songs bei Spotify durchswipen. Rechts = behalten, links = weg (landet in der Playlist „Auffangbecken“ und wird aus den Liked Songs entfernt), hoch = später nochmal.

Reines HTML/CSS/JS ohne Build. Login per Spotify-PKCE, kein Server, kein Secret.

## Lokal starten

```
python -m http.server 8765 --bind 127.0.0.1
```

Dann http://127.0.0.1:8765/ öffnen.

## Spotify-Einrichtung (einmalig)

1. developer.spotify.com/dashboard → „Create app“, „Web API“ und „Web Playback SDK“ anhaken.
2. Redirect URIs: `http://127.0.0.1:8765/` und die GitHub-Pages-Adresse (`https://ayyseb.github.io/ausmisten/`).
3. User Management: eigenen Spotify-Account hinzufügen.
4. Client ID in der App einfügen.

Voraussetzung: Spotify Premium (seit Feb. 2026 Pflicht für eigene Apps, und fürs Abspielen ohnehin nötig).

## Tasten am PC

← weg · → behalten · ↑ später · P zu Playlist hinzufügen · Z rückgängig · Leertaste Pause · J/L 15 s zurück/vor

## Zu eigener Playlist hinzufügen

Der blaue ＋-Button öffnet deine eigenen Playlists (zuletzt benutzte oben, mit Suche). Der Song landet dort, die Karte bleibt stehen, du entscheidest danach wie gewohnt. Der Chip auf der Karte zeigt, wo er drin ist; Tippen auf den Chip nimmt ihn wieder raus.

Aussehen: Aero-Stil aus grow (Himmel, Glas, Gel-Buttons), nachts automatisch dunkel.

## Was wo gespeichert ist

Alles im Browser (localStorage + IndexedDB): Entscheidungen, Fortschritt, Login. Handy und PC haben getrennten Fortschritt. „Weg“-Songs verschwinden aber in Spotify selbst, die tauchen also auf keinem Gerät mehr auf.
