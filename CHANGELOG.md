# Changelog

## 0.6.1

**Improved**
- The Save button on videos no longer depends on the browser saying which tab it sits in: Tape reads the tab itself.
- When saving cannot start, the button says why (point at it for the whole message), and the reason is written to Tape's log.
- A download followed by the Save button is no longer reported as failed when the helper misses one answer.
- The button stays inside small players instead of running past their edge.

## 0.6.0

**New**
- A Save button on the video you point at: Video or Audio, right on the player. It follows the download and turns green when the file is saved. It goes away when the pointer rests, like the player's own controls, and one switch in the panel turns it off.
- Right-click a video, or a link to one, and pick Tape: the video, or its audio only. A search result or a thumbnail is saved without opening it.
- A new panel: the video's cover and length at the top, then what to save (Video, Audio or Subtitles) and its quality, and one big button that says what it will save and how big it is.
- Your downloads wind like a cassette: the tape goes from one reel to the other as the file comes in, and a check pops when it is done.

**Improved**
- Every choice moves smoothly, and nothing moves when your system asks for less motion.
- The panel uses the typefaces of the other sidali.dev apps, Bricolage Grotesque and Figtree, shipped inside the extension.

## 0.5.6

**Improved**
- Your download folder only shows finished files. The pieces of a download (the original stream, the cover picture, the unfinished file) stay in Tape's own folder until it is done.
- Removing a download from the list also deletes the pieces kept to resume it. Pieces left behind are deleted after a week.

## 0.5.5

**Improved**
- YouTube Mix: the qualities show in about 3 seconds instead of 20. A Mix never ends, so Tape no longer counts its videos and saves the one you are on.
- A video that belongs to a playlist: the playlist is counted while the video is read, not before.
- YouTube's home, search and feed pages: the panel says at once to open a video, instead of trying for 25 seconds.

## 0.5.4

**New**
- Subtitles only: saves the video's subtitles as an .srt file, without the video.
- The panel lists the videos the tab played, each with a frame, its length, its size and Tape's pick. Folded until you open it; one click chooses another.

**Improved**
- Video ads are skipped: known ad servers and short streams are left out, and the longest stream is tried first.
- Previews are refused: a result much shorter than the longest stream the tab played is skipped.
- A video played by both the player and its file server shows once.
- A subtitle the site refuses no longer fails the video download.
- Update: when the files on disk are already the latest, the button reloads the extension instead of failing with "Already up to date".

## 0.5.3

**New**
- Edit: on a finished download, opens the video in [Snip](https://github.com/sidalidev/snip) to trim or crop it, when Snip is installed (macOS).

## 0.5.2

**Improved**
- The panel opens instantly: your downloads show from memory, and the qualities are read as soon as a video starts playing, before you open the panel.
- Videos saved from a bare stream carry the page's title inside the file, so players show it instead of the server's file id.

## 0.5.1

**Improved**
- Updates: the version inside the signed archive must match the release and be newer, and archives with links are refused.
- Streams on your local network or computer are never fetched.
- Page titles can no longer change where a file is saved, and only files inside your download folder can ever be removed.
- Download ids are checked, Cancel only stops Tape's own worker, and Tape's state folder is private to your user.
- The installer writes its config and launcher safely whatever the install path.

**Known issues**
- Chromium browsers only, macOS and Linux only.

## 0.5.0

**New**
- Download the video you are watching in one click, or with Alt+Shift+D, using your own browser session.
- Real qualities read from the video, with sizes. 1080p by default when offered.
- Subtitles in the video's own language, embedded in the file.
- Whole playlists and channels, one numbered file per video.
- Audio only, as an .m4a file.
- Cover picture, title, author and date inside the file.
- Choose the folder downloads go to.
- Plain video files downloaded in 16 pieces at once with aria2 (optional).

**Improved**
- Embedded players: the stream is requested the way the player asked for it.
- Every finished file is decoded at three points before it is called done.
- yt-dlp is kept up to date automatically, and Tape updates itself from signed releases.

**Known issues**
- Chromium browsers only (Brave, Chrome, Edge, Vivaldi, Opera, Arc). No Safari or Firefox yet.
- macOS and Linux only.
